-- What he ate and drank. One row is one thing he reported, and the row id is
-- what Health Connect deduplicates by when the phone writes it again.
CREATE TABLE `health_records` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`at` integer NOT NULL,
	`until` integer,
	`label` text NOT NULL,
	`meal` text,
	`kcal` real,
	`sugar_grams` real,
	`alcohol_grams` real,
	`drinks` real,
	`note` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `health_records_at` ON `health_records` (`at`);
