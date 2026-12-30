-- Move the live state into the new shape without losing anything.
--
-- Nothing is dropped: every old table is renamed with a legacy_ prefix, so this
-- can be reversed by renaming them back. The new tables carry the same names the
-- server reads.
--
-- kinds: pkg -> android, tool -> cli, dns -> dns, plus the rows the old model
-- derived at read time (pluck lines, url regexes, blocked https URLs) which are
-- materialised here once as kind = network.

ALTER TABLE entities RENAME TO legacy_entities;
ALTER TABLE sessions RENAME TO legacy_sessions;
ALTER TABLE session_targets RENAME TO legacy_session_targets;
ALTER TABLE ledger RENAME TO legacy_ledger;
ALTER TABLE devices RENAME TO legacy_devices;
ALTER TABLE feature_state RENAME TO legacy_feature_state;

CREATE TABLE entities (
    name TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('android', 'dns', 'cli', 'network')),
    groups TEXT NOT NULL CHECK (json_valid(groups))
) STRICT;

CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    closed_at INTEGER,
    rate_num INTEGER NOT NULL CHECK (rate_num >= 0),
    rate_den INTEGER NOT NULL CHECK (rate_den > 0),
    wildcard INTEGER NOT NULL CHECK (wildcard IN (0, 1)),
    CHECK (ends_at >= starts_at),
    CHECK (closed_at IS NULL OR closed_at >= starts_at)
) STRICT;

CREATE TABLE session_targets (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    entity_name TEXT NOT NULL REFERENCES entities(name),
    PRIMARY KEY (session_id, entity_name)
) STRICT;

CREATE TABLE ledger (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    delta_seconds INTEGER NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL
) STRICT;

CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    token TEXT NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE feature_state (
    name TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

-- The plain rows: one entity per package, tool and domain.
INSERT INTO entities (name, kind, groups)
SELECT
    name,
    CASE kind WHEN 'pkg' THEN 'android' WHEN 'tool' THEN 'cli' ELSE 'dns' END,
    groups_json
FROM legacy_entities
WHERE kind IN ('pkg', 'tool', 'dns')
  AND json_extract(source_json, '$.pluck') IS NOT 1
  AND json_extract(source_json, '$.path') IS NULL
ON CONFLICT (name) DO NOTHING;

-- Pluck lines: one network entity per line the old reader emitted.
INSERT INTO entities (name, kind, groups)
SELECT
    line.value,
    'network',
    json_array('pluck')
FROM legacy_entities, json_each(
    CASE
        WHEN json_type(source_json, '$.lines') = 'array'
            THEN json_extract(source_json, '$.lines')
        ELSE json_array(
            'block ' || name || COALESCE(json_extract(source_json, '$.path'), '')
        )
    END
) AS line
WHERE json_extract(source_json, '$.pluck') = 1
ON CONFLICT (name) DO NOTHING;

-- URL regexes: one network entity per pattern.
INSERT INTO entities (name, kind, groups)
SELECT pattern.value, 'network', json_array('url-regex')
FROM legacy_entities, json_each(json_extract(source_json, '$.urlRegex')) AS pattern
WHERE json_type(source_json, '$.urlRegex') = 'array'
ON CONFLICT (name) DO NOTHING;

-- Phone-side blocked URLs keep the shape the phone was given.
INSERT INTO entities (name, kind, groups)
SELECT
    'block https://' || name || COALESCE(json_extract(source_json, '$.path'), ''),
    'network',
    json_array('curbox')
FROM legacy_entities
WHERE json_extract(source_json, '$.phone') = 1
ON CONFLICT (name) DO NOTHING;

-- Sessions: the timer rows go, the normal one is the live lock.
INSERT INTO sessions (id, starts_at, ends_at, closed_at, rate_num, rate_den, wildcard)
SELECT id, starts_at, ends_at, closed_at, rate_num, rate_den, wildcard
FROM legacy_sessions
WHERE kind = 'normal';

INSERT INTO session_targets (session_id, entity_name)
SELECT target.session_id, entity.name
FROM legacy_session_targets AS target
JOIN legacy_entities AS entity ON entity.id = target.entity_id
JOIN sessions AS session ON session.id = target.session_id;

-- The ledger keeps its entries, its order and its reasons.
INSERT INTO ledger (id, at, delta_seconds, kind, reason)
SELECT id, at_ms, delta_seconds, kind, evidence FROM legacy_ledger;

INSERT INTO devices (id, platform, token, updated_at)
SELECT id, platform, token, COALESCE(updated_at, created_at, 0) FROM legacy_devices;

INSERT INTO feature_state (name, enabled, updated_at)
SELECT name, enabled, updated_at FROM legacy_feature_state;
