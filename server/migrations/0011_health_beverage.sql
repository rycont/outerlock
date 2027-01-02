-- Which drink it was. Health Connect records a beverage type, and a row that
-- cannot say which one would have to guess.
ALTER TABLE `health_records` ADD COLUMN `beverage` text;
