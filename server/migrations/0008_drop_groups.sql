-- The catalog is a list of entries. A group was a label on an entry that let one
-- unlock name several at once; naming the entries is the same request, so the
-- label goes and every row stays.
ALTER TABLE `entities` DROP COLUMN `groups`;
