import { describe, expect, it } from 'vitest'
import { call } from '@orpc/server'
import { featureState } from '../src/endpoints/featureState.ts'
import { d1 } from './d1.ts'

// The procedure and the table it reads are both named featureState. Reading the
// procedure instead of the table builds a query with no table and the endpoint
// answers 500, so this asks the handler itself for the row.
describe('GET /feature-state', () => {
    it('reads the switch row from the table, not from the procedure', async () => {
        const made = d1()
        made.database.exec(`
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
INSERT INTO feature_state VALUES ('social-mode', 0, 1798469042042);
`)
        const env: any = {
            DB: made.db,
            PASSKEY_ORIGIN: 'https://outerlock.rycont.workers.dev',
        }
        const context: any = {
            env,
            mail: true,
            ctx: { waitUntil() {}, passThroughOnException() {} },
            request: new Request(
                'https://outerlock.rycont.workers.dev/feature-state',
            ),
            resHeaders: new Headers(),
        }
        const result: any = await call(featureState, {}, { context })
        expect(result.features).toEqual([
            { name: 'social-mode', enabled: false, updatedAt: 1798469042042 },
        ])
    })
})
