CREATE TABLE "request_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"method" text NOT NULL,
	"path" text NOT NULL,
	"kind" text NOT NULL,
	"status" integer NOT NULL,
	"duration_ms" double precision DEFAULT 0 NOT NULL,
	"bytes_out" bigint DEFAULT 0 NOT NULL,
	"ip" text,
	"user_id" integer,
	"user_name" text,
	"user_email" text
);
--> statement-breakpoint
CREATE INDEX "request_logs_created_idx" ON "request_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "request_logs_path_created_idx" ON "request_logs" USING btree ("path","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_ip_created_idx" ON "request_logs" USING btree ("ip","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_user_created_idx" ON "request_logs" USING btree ("user_id","created_at");