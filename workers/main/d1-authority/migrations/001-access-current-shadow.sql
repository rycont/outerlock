-- Additive bridge: run only on a production-shaped rehearsal until approved.
-- Historical rows, ledger, targets, and existing schema stay untouched.
CREATE TABLE IF NOT EXISTS access_current (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id)
) STRICT;
-- statement boundary
INSERT INTO access_current(singleton,session_id)
 SELECT 1,id FROM sessions WHERE kind='normal' ORDER BY revision DESC LIMIT 1
 ON CONFLICT(singleton) DO NOTHING;
