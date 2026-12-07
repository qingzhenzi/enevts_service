ALTER TABLE "devices" ADD COLUMN "auth_mode" text DEFAULT 'token' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "hmac_secret_enc" text;