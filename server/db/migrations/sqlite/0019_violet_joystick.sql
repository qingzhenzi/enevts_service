ALTER TABLE `resource_samples` ADD `control_cpu_max_pct` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `control_mem_max_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `face_cpu_max_pct` real;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `face_mem_max_bytes` integer;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `engine_cpu_max_pct` real;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `engine_mem_max_bytes` integer;--> statement-breakpoint
ALTER TABLE `resource_samples` ADD `total_cpu_max_pct` real DEFAULT 0 NOT NULL;