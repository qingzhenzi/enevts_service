ALTER TABLE `devices` ADD `auth_mode` text DEFAULT 'token' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `hmac_secret_enc` text;