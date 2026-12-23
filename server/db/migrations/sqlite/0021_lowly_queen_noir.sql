CREATE TABLE `person_marks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`person_id` integer NOT NULL,
	`date_key` text NOT NULL,
	`slot_key` text DEFAULT '' NOT NULL,
	`slot_label` text,
	`reason` text NOT NULL,
	`note` text,
	`created_by_id` integer,
	`created_by_name` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `person_marks_person_date_slot_unique` ON `person_marks` (`person_id`,`date_key`,`slot_key`);--> statement-breakpoint
CREATE INDEX `person_marks_person_date_idx` ON `person_marks` (`person_id`,`date_key`);