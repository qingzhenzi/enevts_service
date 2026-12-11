PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_face_challenges` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`challenge_id` text NOT NULL,
	`person_id` integer,
	`subject_id` text,
	`device_id` integer NOT NULL,
	`purpose` text NOT NULL,
	`group_id` text,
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
INSERT INTO `__new_face_challenges`("id", "challenge_id", "person_id", "subject_id", "device_id", "purpose", "group_id", "nonce", "ticket_jti", "status", "decision", "expires_at", "consumed_at", "created_at", "source_ip") SELECT "id", "challenge_id", "person_id", "subject_id", "device_id", "purpose", "group_id", "nonce", "ticket_jti", "status", "decision", "expires_at", "consumed_at", "created_at", "source_ip" FROM `face_challenges`;--> statement-breakpoint
DROP TABLE `face_challenges`;--> statement-breakpoint
ALTER TABLE `__new_face_challenges` RENAME TO `face_challenges`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `face_challenges_challenge_id_unique` ON `face_challenges` (`challenge_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `face_challenges_ticket_jti_unique` ON `face_challenges` (`ticket_jti`);--> statement-breakpoint
CREATE INDEX `face_challenges_status_expires_idx` ON `face_challenges` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `face_challenges_person_idx` ON `face_challenges` (`person_id`,`created_at`);