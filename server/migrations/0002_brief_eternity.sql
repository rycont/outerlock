ALTER TABLE `ledger` ADD `operation` text;--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_operation_unique` ON `ledger` (`operation`);