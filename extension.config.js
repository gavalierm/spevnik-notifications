// Build config for `directus-extension build` (read by @directus/extensions-sdk).
//
// web-push 4 -> https-proxy-agent 9 -> proxy-agent-negotiate does `await import("kerberos")`
// only for Negotiate proxy auth (optional peer dependency, not installed, never used here).
// Rollup cannot resolve it and prints a warning; the project rule is a build without warnings.
// Marking it external gives the same output (the dynamic import stays as is) without the warning.

export default {
	plugins: [
		{
			name: 'external-optional-kerberos',
			resolveId(source) {
				return source === 'kerberos' ? { id: 'kerberos', external: true } : null;
			},
		},
	],
};
