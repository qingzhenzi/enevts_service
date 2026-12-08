CREATE TABLE `device_activities` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` integer NOT NULL,
	`type` text NOT NULL,
	`actor_id` integer,
	`created_at` integer NOT NULL,
	`meta` text,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `device_activities_device_idx` ON `device_activities` (`device_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `device_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` integer NOT NULL,
	`started_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`ended_at` integer,
	`close_reason` text,
	`source_ip` text,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `device_sessions_device_started_idx` ON `device_sessions` (`device_id`,`started_at`);--> statement-breakpoint
ALTER TABLE `persons` ADD `code` text;--> statement-breakpoint
UPDATE `persons` SET `code` = 'per_' || lower(hex(randomblob(5))) WHERE `code` IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `persons_code_unique` ON `persons` (`code`);