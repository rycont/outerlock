-- Additive replay evidence. Only applied changes insert an operation receipt.
CREATE TABLE IF NOT EXISTS access_operations (
 origin TEXT NOT NULL CHECK(origin IN ('mail','noon')),
 operation_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL CHECK(json_valid(fingerprint)),
 session_id TEXT NOT NULL REFERENCES sessions(id),
 applied_at INTEGER NOT NULL,
 delta_seconds INTEGER NOT NULL,
 PRIMARY KEY(origin,operation_id)
) STRICT;
