CREATE TABLE `request_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` integer NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`status` integer NOT NULL,
	`duration_ms` real DEFAULT 0 NOT NULL,
	`bytes_out` integer DEFAULT 0 NOT NULL,
	`ip` text,
	`user_id` integer,
	`user_name` text,
	`user_email` text
);
--> statement-breakpoint
CREATE INDEX `request_logs_created_idx` ON `request_logs` (`created_at`);--> statement-breakpoint
CREATE INDEX `request_logs_path_created_idx` ON `request_logs` (`path`,`created_at`);--> statement-breakpoint
CREATE INDEX `request_logs_ip_created_idx` ON `request_logs` (`ip`,`created_at`);--> statement-breakpoint
CREATE INDEX `request_logs_user_created_idx` ON `request_logs` (`user_id`,`created_at`);