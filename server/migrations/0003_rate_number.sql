-- The rate is one number: the multiple of the seconds a window costs.
ALTER TABLE `sessions` ADD `rate` real NOT NULL DEFAULT 1;--> statement-breakpoint
UPDATE `sessions` SET `rate` = CAST(`rate_num` AS REAL) / `rate_den` WHERE `rate_den` > 0;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `rate_num`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `rate_den`;
