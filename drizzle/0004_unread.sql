ALTER TABLE `conversations` ADD `read_at` integer;
--> statement-breakpoint
-- Everything sent before unread tracking existed counts as read.
UPDATE `conversations` SET `read_at` = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
