import { bindings, defineConfig, exports, triggers } from 'cf/config'

export default defineConfig({
    worker: {
        name: 'outerlock',
        compatibilityDate: '2026-12-30',
        compatibilityFlags: ['nodejs_compat'],
        entrypoint: 'src/index.ts',
        triggers: [
            // Expiry relock: closes what ran out and pushes the new state.
            triggers.scheduled({ schedule: '* * * * *' }),
            // Noon release (12:00 KST) and the daily 10% decay (00:00 KST).
            triggers.scheduled({ schedule: '0 3 * * *' }),
            triggers.scheduled({ schedule: '0 15 * * *' }),
        ],
        env: {
            DB: bindings.d1({ id: '<SET_AT_DEPLOY>' }),
            RELEASES: bindings.r2({ name: 'outerlock-releases' }),
            ALLOWED_FROM: bindings.text('<SET_AT_DEPLOY>'),
            MAIL_COMMAND_TO: bindings.text('<SET_AT_DEPLOY>'),
            NEXTDNS_API_KEY: bindings.secret(),
            NEXTDNS_DRYRUN: bindings.text('0'),
            PASSKEY_ORIGIN: bindings.text('https://outerlock.rycont.workers.dev'),
            ENROL_SECRET: bindings.secret(),
            FCM_SERVICE_ACCOUNT: bindings.secret(),
        },
        // The old worker's Relay Durable Object held the passkeys and the
        // sessions. Deleting the class takes its namespace and its storage with
        // it in this deploy, and the new server has no binding to it left to
        // remove, so the class and the binding go together (10061/10064).
        // He re-enrols instead of copying the passkeys.
        exports: {
            Relay: exports.durableObject({ state: 'deleted' }),
        },
    },
})
