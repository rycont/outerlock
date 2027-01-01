-- The group column is the place a group is stored, not the group itself: the
-- labels were the problem, so every row starts with none and the column stays.
ALTER TABLE `entities` ADD COLUMN `groups` text NOT NULL DEFAULT '[]';
