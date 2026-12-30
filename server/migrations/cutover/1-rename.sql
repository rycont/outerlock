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
