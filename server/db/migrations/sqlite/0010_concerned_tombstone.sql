CREATE TABLE `face_audit_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`person_id` integer,
	`subject_id` text,
	`device_id` integer,
	`actor_id` integer,
	`action` text NOT NULL,
	`outcome` text NOT NULL,
	`meta` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `face_audit_person_idx` ON `face_audit_events` (`person_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `face_audit_created_idx` ON `face_audit_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `face_challenges` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`challenge_id` text NOT NULL,
	`person_id` integer NOT NULL,
	`subject_id` text NOT NULL,
	`device_id` integer NOT NULL,
	`purpose` text NOT NULL,
	`nonce` text NOT NULL,
	`ticket_jti` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`decision` text,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`created_at` integer NOT NULL,
	`source_ip` text,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `face_challenges_challenge_id_unique` ON `face_challenges` (`challenge_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `face_challenges_ticket_jti_unique` ON `face_challenges` (`ticket_jti`);--> statement-breakpoint
CREATE INDEX `face_challenges_status_expires_idx` ON `face_challenges` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `face_challenges_person_idx` ON `face_challenges` (`person_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `face_enroll_codes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`person_id` integer NOT NULL,
	`code_hash` text NOT NULL,
	`code_prefix` text NOT NULL,
	`created_by` integer,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_device_id` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`used_by_device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `face_enroll_codes_code_hash_unique` ON `face_enroll_codes` (`code_hash`);--> statement-breakpoint
CREATE INDEX `face_enroll_codes_person_idx` ON `face_enroll_codes` (`person_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `face_subjects` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`person_id` integer NOT NULL,
	`subject_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`consent_version` text NOT NULL,
	`consent_at` integer NOT NULL,
	`consent_by` integer,
	`consent_note` text,
	`retention_until` integer NOT NULL,
	`enrolled_at` integer,
	`last_verified_at` integer,
	`template_version` integer,
	`model` text,
	`deleted_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`consent_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `face_subjects_person_id_unique` ON `face_subjects` (`person_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `face_subjects_subject_id_unique` ON `face_subjects` (`subject_id`);--> statement-breakpoint
CREATE INDEX `face_subjects_status_idx` ON `face_subjects` (`status`);