import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "outerlock",
		compatibilityDate: "2026-09-07",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.js",
		triggers: [
			triggers.scheduled({
				schedule: "0 3 * * *",
			}),
			triggers.scheduled({
				schedule: "0 15 * * *",
			}),
		],
		env: {
			NEXTDNS_API_KEY: bindings.secret(),
			AUTHORITY: bindings.d1({id: "<SET_AT_DEPLOY>"}),
			PASSKEYS_ENABLED: bindings.text("1"),
			PASSKEY_ORIGIN: bindings.text("https://outerlock.rycont.workers.dev"),
			LOCK: bindings.kv({
				id: "<SET_AT_DEPLOY>",
			}),
			RELEASES: bindings.r2({
				name: "outerlock-releases",
			}),
			NEXTDNS_SYNC: bindings.worker({
				worker: "outerlock-nextdns",
                exportName: "NextDnsDoorbell",
			}),
			RELAY: bindings.durableObject({
				/**
				 * cf migrate: `RELAY` binds to `Relay`, which this Worker exports. Use `exports.Relay` from `cloudflare:workers` (or `ctx.exports.Relay`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `RELAY` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "outerlock",
				exportName: "Relay",
			}),
		},
		exports: {
			Relay: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
