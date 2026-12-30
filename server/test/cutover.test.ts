import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { beforeAll, describe, expect, it } from 'vitest'

// The old shape, exactly as the live database has it.
const LEGACY = `
CREATE TABLE entities (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
 groups_json TEXT NOT NULL, rate_num INTEGER NOT NULL DEFAULT 1, rate_den INTEGER NOT NULL DEFAULT 1,
 source_json TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE,
 starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, closed_at INTEGER,
 rate_num INTEGER NOT NULL, rate_den INTEGER NOT NULL, wildcard INTEGER NOT NULL, source_json TEXT NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY(session_id,entity_id)) STRICT;
CREATE TABLE ledger (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at_ms INTEGER NOT NULL,
 delta_seconds INTEGER NOT NULL, kind TEXT NOT NULL, evidence TEXT NOT NULL, source_json TEXT NOT NULL) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 updated_by TEXT NOT NULL, source_json TEXT NOT NULL) STRICT;
`

let db: DatabaseSync

const run = (sql: string) => {
    for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean))
        db.exec(statement)
}

beforeAll(() => {
    db = new DatabaseSync(':memory:')
    run(LEGACY)
    run(`
INSERT INTO entities VALUES ('pkg:com.android.vending','pkg','com.android.vending','["phone"]',0,1,'{}');
INSERT INTO entities VALUES ('tool:vp','tool','vp','["desktop"]',1,1,'{}');
INSERT INTO entities VALUES ('dns:x.com','dns','x.com','[]',1,1,'{}');
INSERT INTO entities VALUES ('dns:github.com','dns','github.com','[]',1,1,'{"pluck":true,"lines":["block github.com"]}');
INSERT INTO entities VALUES ('dns:instagram.com','dns','instagram.com','[]',1,1,'{"urlRegex":["^https://instagram\\\\.com/.*$"]}');
INSERT INTO entities VALUES ('dns:google.com','dns','google.com','[]',1,1,'{"pluck":true,"path":"/search"}');
INSERT INTO entities VALUES ('dns:arxiv.org','dns','arxiv.org','[]',1,1,'{"pluck":true}');
INSERT INTO sessions VALUES ('live','normal',10,1000,2000,NULL,1,1,1,'{}');
INSERT INTO sessions VALUES ('timer','pomodoro',11,1000,2000,NULL,1,1,0,'{}');
INSERT INTO session_targets VALUES ('live','dns:x.com');
INSERT INTO ledger VALUES (1,'seed',1000,600,'deposit','mission','{}');
INSERT INTO devices VALUES ('dev_aaaaaaaa-bbbb','android','token-value',1,2,2);
INSERT INTO feature_state VALUES ('social-mode',1,5,'session','{}');
`)
    // The live order: rename the old tables, apply the generated schema, copy.
    run(readFileSync(new URL('../migrations/cutover/1-rename.sql', import.meta.url), 'utf8'))
    run(readFileSync(new URL('../migrations/0000_schema.sql', import.meta.url), 'utf8'))
    run(readFileSync(new URL('../migrations/cutover/2-copy.sql', import.meta.url), 'utf8'))
})

const all = async (sql: string) => db.prepare(sql).all()

describe('the cutover', () => {
    it('keeps every entity under its new kind', async () => {
        const rows = await all('SELECT name, kind FROM entities ORDER BY name')
        expect(rows).toEqual([
            { name: '^https://instagram\\.com/.*$', kind: 'network' },
            { name: 'arxiv.org', kind: 'dns' },
            { name: 'block arxiv.org', kind: 'network' },
            { name: 'block github.com', kind: 'network' },
            { name: 'block google.com/search', kind: 'network' },
            { name: 'com.android.vending', kind: 'android' },
            { name: 'github.com', kind: 'dns' },
            { name: 'instagram.com', kind: 'dns' },
            { name: 'vp', kind: 'cli' },
            { name: 'x.com', kind: 'dns' },
        ])
    })

    it('keeps the live session and drops the timer', async () => {
        expect(await all('SELECT id FROM sessions')).toEqual([{ id: 'live' }])
        expect(await all('SELECT entity_name FROM session_targets')).toEqual([
            { entity_name: 'x.com' },
        ])
    })

    it('keeps the ledger, the devices and the switches', async () => {
        expect(await all('SELECT id, at, delta_seconds, reason FROM ledger')).toEqual([
            { id: 'seed', at: 1000, delta_seconds: 600, reason: 'mission' },
        ])
        expect(await all('SELECT id FROM devices')).toEqual([
            { id: 'dev_aaaaaaaa-bbbb' },
        ])
        expect(await all('SELECT name, enabled FROM feature_state')).toEqual([
            { name: 'social-mode', enabled: 1 },
        ])
    })

    it('leaves the old tables in place', async () => {
        expect(await all('SELECT count(*) AS n FROM legacy_entities')).toEqual([
            { n: 7 },
        ])
    })
})
