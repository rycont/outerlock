CREATE TABLE IF NOT EXISTS entities (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
 groups_json TEXT NOT NULL CHECK(json_valid(groups_json)),
 rate_num INTEGER NOT NULL DEFAULT 1 CHECK(rate_num>=0), rate_den INTEGER NOT NULL DEFAULT 1 CHECK(rate_den>0),
 source_json TEXT NOT NULL CHECK(json_valid(source_json))
) STRICT;
CREATE TABLE IF NOT EXISTS sessions (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('normal','pomodoro','legacy','system')),
 revision INTEGER NOT NULL UNIQUE CHECK(revision>=0), starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate_num INTEGER NOT NULL CHECK(rate_num>=0), rate_den INTEGER NOT NULL CHECK(rate_den>0),
 wildcard INTEGER NOT NULL CHECK(wildcard IN (0,1)), source_json TEXT NOT NULL CHECK(json_valid(source_json)),
 CHECK(ends_at>=starts_at), CHECK(closed_at IS NULL OR closed_at>=starts_at)
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_current ON sessions(kind,revision DESC);
CREATE TABLE IF NOT EXISTS session_targets (
 session_id TEXT NOT NULL REFERENCES sessions(id), entity_id TEXT NOT NULL REFERENCES entities(id), PRIMARY KEY(session_id,entity_id)
) STRICT;
CREATE TABLE IF NOT EXISTS ledger (
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at_ms INTEGER NOT NULL,
 delta_seconds INTEGER NOT NULL, kind TEXT NOT NULL, evidence TEXT NOT NULL,
 source_json TEXT NOT NULL CHECK(json_valid(source_json))
) STRICT;
