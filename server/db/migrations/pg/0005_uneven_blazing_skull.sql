CREATE TABLE "checkin_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"device_id" integer NOT NULL,
	"person_id" integer NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"client_event_id" text,
	"meta" jsonb,
	"source_ip" text
);
--> statement-breakpoint
CREATE TABLE "persons" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text NOT NULL,
	"name" text NOT NULL,
	"department" text,
	"status" text DEFAULT 'active' NOT NULL,
	"meta" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "persons_uid_unique" UNIQUE("uid")
);
--> statement-breakpoint
ALTER TABLE "checkin_events" ADD CONSTRAINT "checkin_events_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_events" ADD CONSTRAINT "checkin_events_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkin_events_device_client_unique" ON "checkin_events" USING btree ("device_id","client_event_id");--> statement-breakpoint
CREATE INDEX "checkin_events_person_occurred_idx" ON "checkin_events" USING btree ("person_id","occurred_at");--> statement-breakpoint
CREATE INDEX "checkin_events_device_occurred_idx" ON "checkin_events" USING btree ("device_id","occurred_at");--> statement-breakpoint
CREATE INDEX "checkin_events_occurred_idx" ON "checkin_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "persons_department_idx" ON "persons" USING btree ("department");