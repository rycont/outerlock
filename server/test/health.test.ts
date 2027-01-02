import { call } from '@orpc/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { router } from '../src/api.ts'
import { d1 } from './d1.ts'

let database: import('node:sqlite').DatabaseSync
let env: any
const SECRET = 'health-device-secret'

const context = (headers: Record<string, string> = {}) => ({
    env,
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} } as any,
    request: new Request('https://outerlock.rycont.workers.dev/health-record', {
        headers,
    }),
})

const device = { 'x-outerlock-device': SECRET }

beforeAll(() => {
    const made = d1()
    database = made.database
    env = {
        DB: made.db,
        PASSKEY_ORIGIN: 'https://outerlock.rycont.workers.dev',
    }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE health_records (id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
 until INTEGER, label TEXT NOT NULL, meal TEXT, kcal REAL, sugar_grams REAL, beverage TEXT,
 alcohol_grams REAL, drinks REAL, note TEXT, created_at INTEGER NOT NULL) STRICT;
CREATE INDEX health_records_at ON health_records (at);
INSERT INTO devices VALUES ('dev_1','android','fcm-fixture-token-0001','${SECRET}',0);
`)
})

describe('writing a record', () => {
    it('stores a meal', async () => {
        const at = Date.now() - 3_600_000
        const stored = await call(
            router.healthRecordAdd,
            {
                id: 'meal-1',
                kind: 'nutrition',
                at,
                until: at + 1_800_000,
                label: '김치찌개',
                meal: 'lunch',
                kcal: 600,
            },
            { context: context(device) },
        )
        expect(stored).toEqual({ id: 'meal-1', kind: 'nutrition', at })
        const rows = await call(router.healthRecordList, undefined, {
            context: context(device),
        })
        expect(rows.map((row: any) => row.id)).toEqual(['meal-1'])
        expect(rows[0].meal).toBe('lunch')
        expect(rows[0].until).toBe(at + 1_800_000)
    })

    it('stores a drink', async () => {
        await call(
            router.healthRecordAdd,
            {
                id: 'drink-1',
                kind: 'alcohol',
                at: Date.now() - 1_800_000,
                label: '소주 한 잔',
                beverage: 'soju',
                alcoholGrams: 8,
                drinks: 0.8,
            },
            { context: context(device) },
        )
        const rows = await call(router.healthRecordList, undefined, {
            context: context(device),
        })
        expect(rows.map((row: any) => row.id)).toEqual(['meal-1', 'drink-1'])
        expect(rows[1].alcoholGrams).toBe(8)
        expect(rows[1].beverage).toBe('soju')
        expect(rows[1].meal).toBeNull()
    })

    it('writes one row when the same id arrives twice', async () => {
        const at = Date.now() - 600_000
        const input = {
            id: 'meal-2',
            kind: 'nutrition' as const,
            at,
            until: at + 600_000,
            label: '토스트',
            meal: 'breakfast' as const,
        }
        await call(router.healthRecordAdd, input, { context: context(device) })
        await call(router.healthRecordAdd, input, { context: context(device) })
        const rows = await call(router.healthRecordList, undefined, {
            context: context(device),
        })
        expect(rows.filter((row: any) => row.id === 'meal-2')).toHaveLength(1)
    })

    it('refuses a meal without an end time', async () => {
        await expect(
            call(
                router.healthRecordAdd,
                {
                    id: 'meal-3',
                    kind: 'nutrition',
                    at: Date.now(),
                    label: '밥',
                    meal: 'dinner',
                },
                { context: context(device) },
            ),
        ).rejects.toThrow()
    })

    it('refuses a drink with no alcohol amount', async () => {
        await expect(
            call(
                router.healthRecordAdd,
                {
                    id: 'drink-2',
                    kind: 'alcohol',
                    at: Date.now(),
                    label: '맥주',
                },
                { context: context(device) },
            ),
        ).rejects.toThrow()
    })

    it('refuses a reader with no credential', async () => {
        await expect(
            call(router.healthRecordList, undefined, { context: context() }),
        ).rejects.toThrow()
    })

    it('leaves out records older than the window', async () => {
        const old = Date.now() - 31 * 24 * 60 * 60 * 1000
        await call(
            router.healthRecordAdd,
            {
                id: 'meal-old',
                kind: 'nutrition',
                at: old,
                until: old + 60_000,
                label: '묵은 기록',
                meal: 'lunch',
            },
            { context: context(device) },
        )
        const rows = await call(router.healthRecordList, undefined, {
            context: context(device),
        })
        expect(rows.map((row: any) => row.id)).not.toContain('meal-old')
    })
})
