// src/operations/worker.js — drain queue, dedup, send, log.
// API handler for the operation entry. UI metadata lives in worker.app.js.

import { acquireLock } from '../lib/lock.js';
import { loadRecipientsForBand } from '../lib/recipients.js';
import { filterByDedup, writeSentLog } from '../lib/dedup.js';
import { shouldNotify, isEventApplicable } from '../lib/notif.js';
import { sendPushBatch } from '../lib/senders/push.js';
import { sendEmailBatch } from '../lib/senders/email.js';
import { buildPushPayload } from '../lib/templates/push.js';
import { buildEmailPayload } from '../lib/templates/email.js';
import { pruneOldEvents, pruneOldSentLog } from '../lib/prune.js';
import { WORKER_BATCH_LIMIT, CHANNELS, INAPP_CHANNEL, COLLECTIONS_WATCHED, classifyEvent } from '../lib/constants.js';
import { notifyAdmins } from '../shared/notify-admin.js';

export default {
	id: 'spevnik-notifications-worker',
	handler: async (_opts, ctx) => {
		const { database, logger, services, getSchema, env } = ctx;

		// Wrap entire worker run in a single transaction so the advisory lock
		// (acquired via pg_try_advisory_xact_lock) auto-releases at commit/rollback.
		// This guarantees same-connection acquire + release across the pool.
		return await database.transaction(async (trx) => {
			const got = await acquireLock(trx);
			if (!got) {
				logger.info('[notif-worker] previous run still active, skipping');
				return { skipped: true };
			}

			try {
				// 1. Drain queue
				const events = await trx('notification_events')
					.whereNull('processed_at')
					.orderBy('created_at', 'asc')
					.limit(WORKER_BATCH_LIMIT)
					.select('*');

				if (!events.length) {
					await pruneOldEvents(trx);
					await pruneOldSentLog(trx);
					return { processed: 0 };
				}

				// 2. Collapse duplicates per (band, entity_collection, entity_id).
				// Priority-aware: konkrétnejší event_key (napr. setlist_attendance_responded)
				// vyhráva nad generic-om (setlist_update) aj keď je v batchi neskorší.
				// Pri rovnakej priorite rozhodne timestamp (latest wins).
				//
				// Motivácia: SPA pri RSVP toggle PATCH-uje aj parent setlists/<id> s
				// re-sent field-mi (napr. {title: "..."}). Bez priority by phantom
				// setlist_update zhodil reálne setlist_attendance_responded.
				// Collapse trieda — eventy rôznych tried sú sémanticky odlišné správy pre
				// (potenciálne) rôznych ľudí, takže sa nesmú navzájom prebiť: "Nový setlist"
				// ide celej kapele, "Pozvánka" je actionable pre pozvaného.
				//
				// V rámci triedy 'content' vyhráva *_create nad *_update, lebo create je
				// jednorazová udalosť — keď ju collapse zahodí, informácia je nenávratne preč,
				// kým update sa pri ďalšej zmene zopakuje. Zodpovedá "Príklad 1" v design
				// spec-e (docs/superpowers/specs/2026-05-10-notifications-extension-design.md):
				// "pridá setlistA → SEND, upraví setlistA → SKIP".
				// Trieda sa počíta cez classifyEvent() (constants.js) — zdieľané s dedup
				// vrstvou (krok 4 + lib/dedup.js), aby sa vzájomne nerozišli. Počíta sa tu
				// raz a ukladá na reprezentanta ako event_class; krok 3 aj krok 4 ho čítajú
				// z ev.event_class namiesto opätovného výpočtu.
				const EVENT_PRIORITY = {
					setlist_attendance_responded: 10,
					setlist_attendance_invited: 9,
					setlist_create: 6,
					song_create: 6,
					song_adopted: 6,
					album_create: 6,
					band_create: 6,
					setlist_update: 5,
					song_update: 5,
				};
				const latestByKey = new Map();
				// Collapse zahodí všetky eventy skupiny okrem víťaza. Pri pozvánkach je ale
				// každý zahodený event samostatný pozvaný človek — jeho access_id existuje
				// len v jeho vlastnom payloade. Bez tejto akumulácie by z dávkového pridania
				// piatich ľudí dostal notifikáciu jediný (ten, čo prežil collapse), lebo krok 3
				// cieli výhradne na access_id-čka z reprezentanta.
				const invitedAccessIdsByKey = new Map();   // collapse key → Set<access_id>
				for (const ev of events) {
					const cls = classifyEvent(ev.event_key);
					const k = `${ev.band_id}|${ev.entity_collection}|${ev.entity_id}|${cls}`;

					if (ev.event_key === 'setlist_attendance_invited') {
						// payload je `json` stĺpec — pg ho vracia už rozparsovaný. String je
						// obrana pre riadky zapísané mimo enqueue hooku (manuálny INSERT, iný driver).
						let pl = ev.payload;
						if (typeof pl === 'string') { try { pl = JSON.parse(pl); } catch { pl = null; } }
						const accessId = pl?.access_id;
						if (accessId) {
							let s = invitedAccessIdsByKey.get(k);
							if (!s) { s = new Set(); invitedAccessIdsByKey.set(k, s); }
							s.add(accessId);
						}
					}

					const prev = latestByKey.get(k);
					if (!prev) {
						latestByKey.set(k, { ...ev, event_class: cls });
						continue;
					}
					const prevP = EVENT_PRIORITY[prev.event_key] ?? 0;
					const newP = EVENT_PRIORITY[ev.event_key] ?? 0;
					if (newP > prevP) {
						latestByKey.set(k, { ...ev, event_class: cls });
					} else if (newP === prevP && new Date(ev.created_at).getTime() > new Date(prev.created_at).getTime()) {
						latestByKey.set(k, { ...ev, event_class: cls });
					}
				}
				const keep = [...latestByKey.values()].map(ev => ({
					...ev,
					invited_access_ids: [...(invitedAccessIdsByKey.get(
						`${ev.band_id}|${ev.entity_collection}|${ev.entity_id}|${ev.event_class}`
					) ?? [])],
				}));
				const allEventIds = events.map(e => e.id);

				// 3. Per-band recipient resolution + content building
				const candidates = [];                    // pre dedup
				const bandsCache = new Map();              // bandId → row
				const entitiesCache = new Map();           // `${collection}|${id}` → row
				const recipientsCache = new Map();         // bandId → recipients[]
				const participantsCache = new Map();       // setlistId → Set<userId> (obsadenie setlistu)
				const bandStaffCache = new Map();          // bandId → Set<userId> (manager/owner)

				let gatedNonPublic = 0;                    // visibility gate: koľko dvojíc (event × príjemca) gate zachytil (viď nižšie)
				let gatedNonParticipant = 0;               // attendance gate: to isté pre obsadenie setlistu (viď nižšie)

				for (const ev of keep) {
					// Defense-in-depth: validate collection name before using as Knex table.
					// entity_collection is written by the hook from COLLECTIONS_WATCHED.
					if (!COLLECTIONS_WATCHED.includes(ev.entity_collection)) {
						logger.warn(`[notif-worker] unknown entity_collection=${ev.entity_collection} ev=${ev.id}, skipping`);
						continue;
					}

					// System-triggered eventy (bulk flows, crons, raw queries bez accountability)
					// nemajú attributable aktora → žiadny human user to "nespravil" → nikto
					// nepotrebuje notif. Pre flow author-ov chcúcich user-facing notifs:
					// nastaviť accountability='all' v flow config-u — actor sa propaguje.
					if (!ev.actor_id) continue;

					// Lazy load band
					let band = bandsCache.get(ev.band_id);
					if (!band) {
						// status je povinný pre visibility gate nižšie (rovnako ako pri entite).
						band = await trx('bands').where('id', ev.band_id).first('id', 'title', 'status');
						// Band sa nenačítal → celý event sa pre tento band preskočí, teda aj pre
						// členov — mlčanie, nie únik. Netreba samostatný status:null fallback ako
						// pri entite, lebo tu sa nižšie neprejde vôbec.
						if (!band) continue;
						bandsCache.set(ev.band_id, band);
					}

					// Lazy load entity. Setlists ťahajú aj `date` — templates ho zobrazujú
					// vedľa title-u, lebo ten istý setlist môže mať rovnaký názov ako iný
					// (napr. "Nedeľa") a dátum je jediný unikátny identifikátor pre usera.
					const entKey = `${ev.entity_collection}|${ev.entity_id}`;
					let entity = entitiesCache.get(entKey);
					if (!entity) {
						// status je povinný pre visibility gate nižšie — bez neho by nečlen
						// dostal notifikáciu aj za private/unlisted/archived obsah.
						const entityFields = ev.entity_collection === 'setlists'
							? ['id', 'title', 'date', 'status']
							: ['id', 'title', 'status'];
						entity = await trx(ev.entity_collection).where('id', ev.entity_id).first(...entityFields).catch(() => null);
						// Bez statusu sa entita považuje za neverejnú — fail-safe smerom
						// k mlčaniu, nie k úniku.
						if (!entity) entity = { id: ev.entity_id, title: '', status: null };
						entitiesCache.set(entKey, entity);
					}

					// Template context — entityCollection umožňuje rozlíšiť album-driven band_create
					// (piggyback) vs. skutočné band_create v rovnakom event_key.
					let extraCtx = { entityCollection: ev.entity_collection };
					if (ev.event_key === 'setlist_attendance_responded') {
						const counts = await trx('setlist_participants')
							.where('setlists_id', ev.entity_id)
							.select(trx.raw(`
								COUNT(*) FILTER (WHERE attendance_status = true)::int AS confirmed,
								COUNT(*) FILTER (WHERE attendance_status = false)::int AS declined,
								COUNT(*) FILTER (WHERE attendance_status IS NOT NULL)::int AS responded,
								COUNT(*)::int AS total
							`))
							.first();
						extraCtx = {
							...extraCtx,
							confirmedCount: counts?.confirmed ?? 0,
							declinedCount: counts?.declined ?? 0,
							respondedCount: counts?.responded ?? 0,
							totalCount: counts?.total ?? 0,
						};
					}
					if (ev.event_key === 'song_adopted') {
						// Názov kapely, ktorá pieseň prevzala (payload z enqueue hooku).
						let pl = ev.payload;
						if (typeof pl === 'string') { try { pl = JSON.parse(pl); } catch { pl = null; } }
						const target = pl?.target_band != null
							? await trx('bands').where('id', pl.target_band).first('title').catch(() => null)
							: null;
						extraCtx = { ...extraCtx, targetBandTitle: target?.title ?? '', linked: pl?.linked === true };
					}

					// Recipients for this band — cached per worker run
					let recipients = recipientsCache.get(ev.band_id);
					if (!recipients) {
						recipients = await loadRecipientsForBand(trx, ev.band_id);
						recipientsCache.set(ev.band_id, recipients);
					}

					// ATTENDANCE GATE — množina užívateľov, ktorých sa tento event vôbec týka.
					// `null` = netýka sa (content event), gate sa neaplikuje.
					//
					// Attendance eventy NIE SÚ broadcast celej kapele, hoci ich sem loadRecipientsForBand
					// takto prináša — ten vracia každého, kto má `settings.notifications.bands[X]`, a
					// o obsadení setlistu nevie nič. Bez tohto gate-u dostal „Pozvánku" každý člen aj
					// public follower; overené na produkcii 2026-08-23 na setliste 129: 12 príjemcov,
					// z toho 5 reálne pozvaných. Spec to definuje jednoznačne — „recipient=participant.user"
					// (docs/superpowers/specs/2026-05-10-notifications-extension-design.md, §Special case
					// setlist_participants) — implementácia to nikdy nezrealizovala.
					//
					// Dve triedy majú rôzny okruh, lebo nesú rôznu správu:
					//   invited   → výhradne pozvaný. Je to actionable výzva na RSVP, adresná.
					//   responded → obsadenie setlistu + manageri/owneri kapely. Text je agregát
					//               („+4/-0 z 6"), teda stav obsadenia: patrí tomu, kto v setliste hrá,
					//               a tomu, kto obsadenie rieši. Zodpovedá spec-u §responded aggregation
					//               („manažér … dostane jednu notifikáciu typu potvrdený X/Y") aj ACL
					//               matici („iný člen potvrdil účasť").
					//
					// Rola sa deteguje `manager IS NOT NULL` / `owner IS NOT NULL` — rovnaká konvencia
					// ako spevnik/src/lib/auth/auth.svelte.js:95-97. Tie stĺpce sú viditeľnosti roly
					// (public/unlisted/private), NULL = rolu nemá; hodnota sama je pre nás irelevantná.
					let attendanceAllowed = null;
					// STAFF GATE pre prevzatie piesne (spevnik/D-0001): upozornenie, že inú
					// kapelu pieseň prevzala, patrí iba správcom a vlastníkom kapely pôvodnej
					// piesne, nie členom ani public followerom. Rovnaká konvencia roly ako
					// pri responded nižšie (manager/owner IS NOT NULL), aj cache je spoločná.
					// Premenná sa volá podľa attendance, lebo jej gate nižšie je ten istý.
					if (ev.event_key === 'song_adopted') {
						let staff = bandStaffCache.get(ev.band_id);
						if (!staff) {
							const rows = await trx('access')
								.where('band', ev.band_id)
								.andWhere(function () {
									this.whereNotNull('manager').orWhereNotNull('owner');
								})
								.select('user');
							staff = new Set(rows.map(x => x.user).filter(Boolean));
							bandStaffCache.set(ev.band_id, staff);
						}
						attendanceAllowed = staff;
					}
					if (ev.event_class === 'attendance') {
						let participants = participantsCache.get(ev.entity_id);
						if (!participants) {
							const rows = await trx('setlist_participants')
								.join('access', 'access.id', 'setlist_participants.access_id')
								.where('setlist_participants.setlists_id', ev.entity_id)
								.select('access.user as user_id');
							participants = new Set(rows.map(x => x.user_id).filter(Boolean));
							participantsCache.set(ev.entity_id, participants);
						}

						if (ev.event_key === 'setlist_attendance_invited') {
							// Presné cielenie na práve pozvaných (access_id z payloadov, viď krok 2).
							// Bez neho by pri každom novom pozvanom dostali „Pozvánku" znova aj tí,
							// čo v setliste sedia od začiatku — pre nich to nie je nová informácia.
							const ids = ev.invited_access_ids ?? [];
							if (ids.length) {
								const rows = await trx('access').whereIn('id', ids).select('user');
								attendanceAllowed = new Set(rows.map(x => x.user).filter(Boolean));
							} else {
								// Payload bez access_id (eventy spred tejto verzie, manuálny INSERT).
								// Fallback na obsadenie setlistu: širšie než presné cielenie, stále
								// nikdy nie celá kapela.
								attendanceAllowed = new Set(participants);
							}
						} else {
							let staff = bandStaffCache.get(ev.band_id);
							if (!staff) {
								const rows = await trx('access')
									.where('band', ev.band_id)
									.andWhere(function () {
										this.whereNotNull('manager').orWhereNotNull('owner');
									})
									.select('user');
								staff = new Set(rows.map(x => x.user).filter(Boolean));
								bandStaffCache.set(ev.band_id, staff);
							}
							attendanceAllowed = new Set([...participants, ...staff]);
						}
					}

					// buildPushPayload je čistá funkcia nad band/entity/extraCtx, ktoré sú v
					// tomto bode už hotové a od príjemcu nezávisia — stavia sa raz za event,
					// nie 2x za príjemcu (in-app + push vetva nižšie), takže to nestojí ďalší dotaz.
					const pushPayload = buildPushPayload(ev.event_key, band, entity, extraCtx);

					for (const r of recipients) {
						// Skip aktor — user nemá dostávať notif o vlastnej akcii.
						if (r.id === ev.actor_id) continue;

						// Zámerne pred visibility gate aj pred vznikom akéhokoľvek kandidáta:
						// platí rovnako pre push, email aj in-app (badge/žurnál). Attendance
						// event sa k nečlenovi nedostane ani teoreticky, takže gatedNonPublic
						// zostáva vyhradený pre content eventy a obe čísla ostávajú čitateľné.
						if (attendanceAllowed && !attendanceAllowed.has(r.id)) { gatedNonParticipant++; continue; }

						// VISIBILITY GATE — bezpečnostná podmienka, nie preferenčná.
						// Nečlen kapely (public follower) dostane notifikáciu výhradne za
						// `public` obsah `public` kapely. Pre unlisted/private/archived by inak
						// dostal názov entity v tele push správy na lock screen — teda obsah, na
						// ktorý nemá právo. Overené na produkcii 2026-08-17: 10 riadkov v sent_log
						// za `unlisted` setlisty, z toho 5 reálne odoslaných push správ.
						//
						// Status entity nestačí: follow záznam vzniká len pri public kapele, ale
						// keď sa kapela neskôr prepne na unlisted/private/archived, existujúci
						// follow sa nemaže (SPA syncNotificationBands existujúce záznamy neruší) —
						// bez kontroly band.status by follower dostával notifikácie za kapelu,
						// ktorú by cez API už nevidel.
						//
						// Zámerne pred vznikom akéhokoľvek kandidáta, aby platila rovnako
						// pre push, email aj in-app. Členom sa nemení nič.
						if (!r.isMember && (entity.status !== 'public' || band.status !== 'public')) { gatedNonPublic++; continue; }

						// In-app kandidát — vzniká pre príjemcu, ktorého rola daný event vôbec
						// zahŕňa (isEventApplicable), nezávisle od kanálových preferencií.
						// Zámerne bez shouldNotify(): kto má push aj email vypnutý, by inak
						// mal badge natrvalo na nule — teda presne ten, pre koho je in-app
						// indikátor určený. Rolový rozsah sa ale rešpektovať MUSÍ: recipients
						// z loadRecipientsForBand zahŕňajú aj public followerov, ktorých seed
						// pokrýva len FOLLOWER_EVENTS (setlist_create, song_create) — bez tohto
						// gate-u by follower dostal badge aj za eventy mimo svojej roly
						// (setlist_update, setlist_attendance_*), o ktorých by ho inak žiadny
						// kanál nikdy neinformoval. Neodosiela sa nikam (nemá _send), prechádza
						// však rovnakým dedupom ako ostatné kanály (vlastný 30-min kľúč).
						if (isEventApplicable(r.notifications, ev.band_id, ev.event_key)) {
							// Uloží sa do sent_log a SPA ho vypíše v notifikačnom žurnáli. Vďaka
							// tomu je žurnál presne to isté, čo dostal push, bez druhej
							// implementácie textov v SPA.
							candidates.push({
								user_id: r.id,
								band_id: ev.band_id,
								entity_collection: ev.entity_collection,
								entity_id: ev.entity_id,
								event_class: ev.event_class,
								channel: INAPP_CHANNEL,
								title: pushPayload.title,
								body: pushPayload.body,
								url: pushPayload.url,
							});
						}

						for (const channel of CHANNELS) {
							// SPA channel naming: 'device' (push), 'email' (email).
							// Extension internal: 'push' / 'email'. Conversion at consumer call.
							const spaChannel = channel === 'email' ? 'email' : 'device';
							if (!shouldNotify(r.notifications, ev.band_id, ev.event_key, spaChannel)) continue;
							if (channel === 'push' && r.devices.length === 0) continue;
							if (channel === 'email' && !r.email) continue;

							// Build per-channel send items
							if (channel === 'push') {
								for (const dev of r.devices) {
									candidates.push({
										user_id: r.id,
										band_id: ev.band_id,
										entity_collection: ev.entity_collection,
										entity_id: ev.entity_id,
										event_class: ev.event_class,
										channel: 'push',
										_send: { device: dev, payload: pushPayload },
									});
								}
							} else {
								const payload = buildEmailPayload(ev.event_key, band, entity, extraCtx);
								candidates.push({
									user_id: r.id,
									band_id: ev.band_id,
									entity_collection: ev.entity_collection,
									entity_id: ev.entity_id,
									event_class: ev.event_class,
									channel: 'email',
									_send: { email: r.email, payload },
								});
							}
						}
					}
				}

				// 4. Dedup
				const passedDedup = await filterByDedup(trx, candidates.map(c => ({
					user_id: c.user_id, band_id: c.band_id,
					entity_collection: c.entity_collection, entity_id: c.entity_id,
					event_class: c.event_class, channel: c.channel,
				})));

				const passedKeys = new Set(passedDedup.map(p => `${p.user_id}|${p.band_id}|${p.entity_collection}|${p.entity_id}|${p.event_class}|${p.channel}`));
				const sendable = candidates.filter(c =>
					passedKeys.has(`${c.user_id}|${c.band_id}|${c.entity_collection}|${c.entity_id}|${c.event_class}|${c.channel}`)
				);

				// Within sendable: collapse multiple-devices-per-user-per-channel for dedup write.
				const seenLogKeys = new Set();
				const logEntries = [];
				for (const s of sendable) {
					const k = `${s.user_id}|${s.band_id}|${s.entity_collection}|${s.entity_id}|${s.event_class}|${s.channel}`;
					if (seenLogKeys.has(k)) continue;
					seenLogKeys.add(k);
					logEntries.push({
						user_id: s.user_id, band_id: s.band_id,
						entity_collection: s.entity_collection, entity_id: s.entity_id,
						event_class: s.event_class, channel: s.channel,
						title: s.title ?? null, body: s.body ?? null, url: s.url ?? null,
					});
				}

				// 5. Send
				// channel a event_class MUSIA zostať v sendItems — sender vracia delivered
				// unchanged a step 6 (deliveredUserKeys) skladá Set key cez d.channel/d.event_class.
				// Bez nich key obsahuje 'undefined' a finalLog filter zhodí všetky entries → 0 INSERT-ov.
				const pushItems = sendable.filter(s => s.channel === 'push').map(s => ({
					user_id: s.user_id, band_id: s.band_id,
					entity_collection: s.entity_collection, entity_id: s.entity_id,
					event_class: s.event_class, channel: 'push',
					device: s._send.device, payload: s._send.payload,
				}));
				const emailItems = sendable.filter(s => s.channel === 'email').map(s => ({
					user_id: s.user_id, band_id: s.band_id,
					entity_collection: s.entity_collection, entity_id: s.entity_id,
					event_class: s.event_class, channel: 'email',
					email: s._send.email, payload: s._send.payload,
				}));

				const pushResult = await sendPushBatch(pushItems, { env, database: trx, logger });
				const emailResult = await sendEmailBatch(emailItems, { services, getSchema, logger });

				// 6. Write sent_log only for users who had at least one delivered send per channel.
				const deliveredUserKeys = new Set();
				for (const d of [...pushResult.delivered, ...emailResult.delivered]) {
					deliveredUserKeys.add(`${d.user_id}|${d.band_id}|${d.entity_collection}|${d.entity_id}|${d.event_class}|${d.channel}`);
				}
				// In-app nemá sender, takže nikdy nebude v deliveredUserKeys — potrebuje
				// vlastnú cestu do finalLog. deliveredUserKeys filter existuje preto, aby
				// sa nezapisovali NEÚSPEŠNÉ odoslania; in-app nič neodosiela, takže preň
				// nemá čo zlyhať. Bez tejto vetvy je badge natrvalo nula a chyba je tichá.
				const finalLog = logEntries.filter(l =>
					l.channel === INAPP_CHANNEL ||
					deliveredUserKeys.has(`${l.user_id}|${l.band_id}|${l.entity_collection}|${l.entity_id}|${l.event_class}|${l.channel}`)
				);
				await writeSentLog(trx, finalLog);

				// 7. Mark all queue events processed (both kept and absorbed-by-collapse)
				await trx('notification_events')
					.whereIn('id', allEventIds)
					.update({ processed_at: new Date().toISOString() });

				// 8. Prune
				await pruneOldEvents(trx);
				await pruneOldSentLog(trx);

				const inappLogged = finalLog.filter(l => l.channel === INAPP_CHANNEL).length;
				logger.info(`[notif-worker] processed=${events.length} kept=${keep.length} push_sent=${pushResult.delivered.length} email_sent=${emailResult.delivered.length} inapp_logged=${inappLogged} gated_non_public=${gatedNonPublic} gated_non_participant=${gatedNonParticipant} expired=${pushResult.expiredDeviceIds.length}`);

				return {
					processed: events.length,
					collapsed: events.length - keep.length,
					push_sent: pushResult.delivered.length,
					email_sent: emailResult.delivered.length,
					inapp_logged: inappLogged,
					gated_non_public: gatedNonPublic,
					gated_non_participant: gatedNonParticipant,
					expired_devices: pushResult.expiredDeviceIds.length,
				};
			} catch (err) {
				logger.error(`[notif-worker] fatal: ${err.message}`, err);
				// Throw inside transaction → automatic rollback → lock auto-released.
				throw err;
			}
		}).catch(async (err) => {
			// Outer catch: log + notify admins + return error response (don't rethrow into Directus flow).
			logger.error(`[notif-worker] transaction failed: ${err.message}`);
			await notifyAdmins(ctx, 'spevnik-notifications:worker', err, { phase: 'transaction' });
			return { error: err.message };
		});
	},
};
