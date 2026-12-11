ALTER TABLE "face_challenges" ADD COLUMN "group_id" text;--> statement-breakpoint
ALTER TABLE "face_subjects" ADD COLUMN "group_id" text DEFAULT 'default' NOT NULL;