CREATE TABLE `automation_rule_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`rule_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`device_id` integer,
	`type` text NOT NULL,
	`params` text,
	`delay_ms` integer DEFAULT 0 NOT NULL,
	`timeout_ms` integer DEFAULT 2000 NOT NULL,
	`retries` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`rule_id`) REFERENCES `automation_rules`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `automation_rule_actions_rule_idx` ON `automation_rule_actions` (`rule_id`,`seq`);--> statement-breakpoint
CREATE INDEX `automation_rule_actions_device_idx` ON `automation_rule_actions` (`device_id`);--> statement-breakpoint
CREATE TABLE `automation_rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`site_id` integer,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`priority` integer DEFAULT 100 NOT NULL,
	`trigger` text NOT NULL,
	`conditions` text DEFAULT '[]' NOT NULL,
	`cooldown_ms` integer DEFAULT 0 NOT NULL,
	`max_runs_per_day` integer,
	`stop_on_error` integer DEFAULT false NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`site_id`) REFERENCES `sites`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `automation_rules_site_idx` ON `automation_rules` (`site_id`,`enabled`);--> statement-breakpoint
CREATE TABLE `automation_run_actions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`device_id` integer,
	`action_id` text NOT NULL,
	`type` text NOT NULL,
	`params` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`dispatched_at` integer,
	`acked_at` integer,
	`expires_at` integer,
	FOREIGN KEY (`run_id`) REFERENCES `automation_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_run_actions_action_id_unique` ON `automation_run_actions` (`action_id`);--> statement-breakpoint
CREATE INDEX `automation_run_actions_run_idx` ON `automation_run_actions` (`run_id`,`seq`);--> statement-breakpoint
CREATE TABLE `automation_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`rule_id` integer,
	`rule_version` integer,
	`rule_snapshot` text,
	`dedupe_key` text NOT NULL,
	`trigger_type` text NOT NULL,
	`trigger_ref` text,
	`source_device_id` integer,
	`person_id` integer,
	`status` text DEFAULT 'queued' NOT NULL,
	`reason` text,
	`trace_id` text,
	`payload` text,
	`started_at` integer,
	`finished_at` integer,
	`latency_ms` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`rule_id`) REFERENCES `automation_rules`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`source_device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_runs_dedupe_key_unique` ON `automation_runs` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `automation_runs_created_idx` ON `automation_runs` (`created_at`);--> statement-breakpoint
CREATE INDEX `automation_runs_rule_idx` ON `automation_runs` (`rule_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `automation_runs_device_idx` ON `automation_runs` (`source_device_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `device_commands` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`action_id` text NOT NULL,
	`device_id` integer NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`expires_at` integer NOT NULL,
	`acked_at` integer,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_commands_action_id_unique` ON `device_commands` (`action_id`);--> statement-breakpoint
CREATE INDEX `device_commands_device_status_idx` ON `device_commands` (`device_id`,`status`);--> statement-breakpoint
CREATE INDEX `device_commands_expires_idx` ON `device_commands` (`expires_at`);--> statement-breakpoint
CREATE TABLE `sites` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`timezone` text DEFAULT 'Asia/Shanghai' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sites_key_unique` ON `sites` (`key`);--> statement-breakpoint
ALTER TABLE `devices` ADD `site_id` integer REFERENCES sites(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `devices` ADD `kind` text DEFAULT 'terminal' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `transport` text DEFAULT 'http' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `parent_id` integer REFERENCES devices(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `devices` ADD `capabilities` text;