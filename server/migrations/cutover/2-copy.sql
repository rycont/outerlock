-- Copy the live rows into the tables migrations/0000_schema.sql creates.
-- Run after 1-rename.sql and after the generated schema is applied.

-- The plain rows: one entity per package, tool and domain.
INSERT INTO entities (name, kind, groups)
SELECT
    name,
    CASE kind WHEN 'pkg' THEN 'android' WHEN 'tool' THEN 'cli' ELSE 'dns' END,
    groups_json
FROM legacy_entities
-- A domain that is also pluck'd stays a dns entity too: it is blocked at the
-- DNS layer and at the Pluck layer, and the rewrite must not drop either.
WHERE kind IN ('pkg', 'tool', 'dns')
  AND json_extract(source_json, '$.path') IS NULL
  AND (
      json_extract(source_json, '$.pluck') IS NOT 1
      OR kind = 'dns'
  )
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
--
-- The old model never marked a session closed when it expired: it left
-- closed_at NULL and bumped revision on the next write, and the money went into
-- the ledger as access:<id> rows. A copied row like that looks expired-but-open
-- to the new server, whose minute sweep would charge it again for time the old
-- ledger already booked. So a copied session arrives settled: closed_at is the
-- end it ran to, whether or not the old row said so.
INSERT INTO sessions (id, starts_at, ends_at, closed_at, rate_num, rate_den, wildcard)
SELECT id, starts_at, ends_at, COALESCE(closed_at, ends_at), rate_num, rate_den, wildcard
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
