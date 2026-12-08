CREATE TABLE "device_activities" (
	"id" serial PRIMARY KEY NOT NULL,
	"device_id" integer NOT NULL,
	"type" text NOT NULL,
	"actor_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"meta" jsonb
);
--> statement-breakpoint
CREATE TABLE "device_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"device_id" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"close_reason" text,
	"source_ip" text
);
--> statement-breakpoint
ALTER TABLE "persons" ADD COLUMN "code" text;--> statement-breakpoint
ALTER TABLE "device_activities" ADD CONSTRAINT "device_activities_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_activities" ADD CONSTRAINT "device_activities_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_sessions" ADD CONSTRAINT "device_sessions_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_activities_device_idx" ON "device_activities" USING btree ("device_id","created_at");--> statement-breakpoint
CREATE INDEX "device_sessions_device_started_idx" ON "device_sessions" USING btree ("device_id","started_at");--> statement-breakpoint
ALTER TABLE "persons" ADD CONSTRAINT "persons_code_unique" UNIQUE("code");