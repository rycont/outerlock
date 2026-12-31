// A D1 face over node:sqlite, matching what drizzle's d1 session reads.
import { DatabaseSync } from 'node:sqlite'

export function d1() {
    const database = new DatabaseSync(':memory:')
    const statement = (query: string, bound: unknown[] = []) => {
        const rows = (values: unknown[]) =>
            database.prepare(query).all(...(values as never[])) as any[]
        return {
            bind: (...next: unknown[]) => statement(query, next),
            all: async (...next: unknown[]) => ({
                results: rows(next.length ? next : bound),
                success: true,
                meta: {},
            }),
            raw: async (...next: unknown[]) =>
                rows(next.length ? next : bound).map((row) =>
                    Object.values(row),
                ),
            run: async (...next: unknown[]) => ({
                success: true,
                meta: database
                    .prepare(query)
                    .run(...((next.length ? next : bound) as never[])),
            }),
            first: async (...next: unknown[]) =>
                rows(next.length ? next : bound)[0] ?? null,
        }
    }
    const db = {
        prepare: (query: string) => statement(query),
        batch: async (items: any[]) =>
            Promise.all(items.map((item) => item.all())),
        exec: async (query: string) => {
            database.exec(query)
            return { count: 0, duration: 0 }
        },
        dump: async () => new ArrayBuffer(0),
    }
    return { db: db as unknown as D1Database, database }
}
