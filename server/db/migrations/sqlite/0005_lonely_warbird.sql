CREATE TABLE `checkin_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` integer NOT NULL,
	`person_id` integer NOT NULL,
	`occurred_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`client_event_id` text,
	`meta` text,
	`source_ip` text,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `checkin_events_device_client_unique` ON `checkin_events` (`device_id`,`client_event_id`);--> statement-breakpoint
CREATE INDEX `checkin_events_person_occurred_idx` ON `checkin_events` (`person_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `checkin_events_device_occurred_idx` ON `checkin_events` (`device_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `checkin_events_occurred_idx` ON `checkin_events` (`occurred_at`);--> statement-breakpoint
CREATE TABLE `persons` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uid` text NOT NULL,
	`name` text NOT NULL,
	`department` text,
	`status` text DEFAULT 'active' NOT NULL,
	`meta` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `persons_uid_unique` ON `persons` (`uid`);--> statement-breakpoint
CREATE INDEX `persons_department_idx` ON `persons` (`department`);