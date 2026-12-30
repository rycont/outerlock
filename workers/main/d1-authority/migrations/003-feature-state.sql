-- Additive: feature flags and push device registrations live in D1.
-- Nothing is dropped or renamed; the social-mode record is copied here from the
-- relay's storage on its first read and kept in step by the same serialized
-- writer, so no second writer appears during the rollout.
CREATE TABLE IF NOT EXISTS feature_state (
 name TEXT PRIMARY KEY,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 updated_at INTEGER NOT NULL,
 updated_by TEXT NOT NULL CHECK(updated_by IN ('session','mail','schedule','seed')),
 source_json TEXT NOT NULL CHECK(json_valid(source_json))
) STRICT;
CREATE TABLE IF NOT EXISTS devices (
 id TEXT PRIMARY KEY,
 platform TEXT NOT NULL CHECK(platform IN ('android','linux')),
 token TEXT NOT NULL UNIQUE,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 last_seen_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS devices_platform ON devices(platform, updated_at DESC);
