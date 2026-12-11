ALTER TABLE `face_challenges` ADD `group_id` text;--> statement-breakpoint
ALTER TABLE `face_subjects` ADD `group_id` text DEFAULT 'default' NOT NULL;