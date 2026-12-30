import { bindings, defineConfig, triggers } from 'cf/config'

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
            AUTHORITY: bindings.d1({ id: '<SET_AT_DEPLOY>' }),
            LOCK: bindings.kv({ id: '<SET_AT_DEPLOY>' }),
            RELEASES: bindings.r2({ name: 'outerlock-releases' }),
            EMAIL: bindings.sendEmail({}),
            INBOX: bindings.kv({ id: '<SET_AT_DEPLOY>' }),
            ALLOWED_FROM: bindings.text('<SET_AT_DEPLOY>'),
            MAIL_COMMAND_TO: bindings.text('<SET_AT_DEPLOY>'),
            NEXTDNS_API_KEY: bindings.secret(),
            NEXTDNS_DRYRUN: bindings.text('0'),
            PASSKEY_ORIGIN: bindings.text('https://outerlock.rycont.workers.dev'),
            ENROL_SECRET: bindings.secret(),
            FCM_SERVICE_ACCOUNT: bindings.secret(),
        },
    },
})
