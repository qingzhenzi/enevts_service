CREATE TABLE "face_audit_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer,
	"subject_id" text,
	"device_id" integer,
	"actor_id" integer,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "face_challenges" (
	"id" serial PRIMARY KEY NOT NULL,
	"challenge_id" text NOT NULL,
	"person_id" integer NOT NULL,
	"subject_id" text NOT NULL,
	"device_id" integer NOT NULL,
	"purpose" text NOT NULL,
	"nonce" text NOT NULL,
	"ticket_jti" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_ip" text,
	CONSTRAINT "face_challenges_challenge_id_unique" UNIQUE("challenge_id"),
	CONSTRAINT "face_challenges_ticket_jti_unique" UNIQUE("ticket_jti")
);
--> statement-breakpoint
CREATE TABLE "face_enroll_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"code_hash" text NOT NULL,
	"code_prefix" text NOT NULL,
	"created_by" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_device_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "face_enroll_codes_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "face_subjects" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"subject_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"consent_version" text NOT NULL,
	"consent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consent_by" integer,
	"consent_note" text,
	"retention_until" timestamp with time zone NOT NULL,
	"enrolled_at" timestamp with time zone,
	"last_verified_at" timestamp with time zone,
	"template_version" integer,
	"model" text,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "face_subjects_person_id_unique" UNIQUE("person_id"),
	CONSTRAINT "face_subjects_subject_id_unique" UNIQUE("subject_id")
);
--> statement-breakpoint
ALTER TABLE "face_audit_events" ADD CONSTRAINT "face_audit_events_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_audit_events" ADD CONSTRAINT "face_audit_events_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_audit_events" ADD CONSTRAINT "face_audit_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_challenges" ADD CONSTRAINT "face_challenges_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_challenges" ADD CONSTRAINT "face_challenges_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_enroll_codes" ADD CONSTRAINT "face_enroll_codes_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_enroll_codes" ADD CONSTRAINT "face_enroll_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_enroll_codes" ADD CONSTRAINT "face_enroll_codes_used_by_device_id_devices_id_fk" FOREIGN KEY ("used_by_device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_subjects" ADD CONSTRAINT "face_subjects_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "face_subjects" ADD CONSTRAINT "face_subjects_consent_by_users_id_fk" FOREIGN KEY ("consent_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "face_audit_person_idx" ON "face_audit_events" USING btree ("person_id","created_at");--> statement-breakpoint
CREATE INDEX "face_audit_created_idx" ON "face_audit_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "face_challenges_status_expires_idx" ON "face_challenges" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "face_challenges_person_idx" ON "face_challenges" USING btree ("person_id","created_at");--> statement-breakpoint
CREATE INDEX "face_enroll_codes_person_idx" ON "face_enroll_codes" USING btree ("person_id","created_at");--> statement-breakpoint
CREATE INDEX "face_subjects_status_idx" ON "face_subjects" USING btree ("status");