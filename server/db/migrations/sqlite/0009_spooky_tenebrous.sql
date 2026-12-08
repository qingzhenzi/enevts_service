ALTER TABLE `checkin_events` ADD `direction` text;--> statement-breakpoint
CREATE INDEX `checkin_events_direction_occurred_idx` ON `checkin_events` (`direction`,`occurred_at`);