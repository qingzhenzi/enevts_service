CREATE TABLE `resource_samples` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sampled_at` integer NOT NULL,
	`control_cpu_pct` real DEFAULT 0 NOT NULL,
	`control_mem_bytes` integer DEFAULT 0 NOT NULL,
	`face_cpu_pct` real,
	`face_mem_bytes` integer,
	`engine_cpu_pct` real,
	`engine_mem_bytes` integer,
	`total_cpu_pct` real DEFAULT 0 NOT NULL,
	`total_mem_bytes` integer DEFAULT 0 NOT NULL,
	`disk_pct` real
);
--> statement-breakpoint
CREATE INDEX `resource_samples_at_idx` ON `resource_samples` (`sampled_at`);--> statement-breakpoint
CREATE TABLE `traffic_buckets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bucket_start` integer NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`status_class` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`bytes_out` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `traffic_buckets_unique` ON `traffic_buckets` (`bucket_start`,`path`,`kind`,`status_class`);--> statement-breakpoint
CREATE INDEX `traffic_buckets_start_idx` ON `traffic_buckets` (`bucket_start`);