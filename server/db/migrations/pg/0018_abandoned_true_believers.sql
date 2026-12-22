CREATE TABLE "resource_samples" (
	"id" serial PRIMARY KEY NOT NULL,
	"sampled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"control_cpu_pct" double precision DEFAULT 0 NOT NULL,
	"control_mem_bytes" bigint DEFAULT 0 NOT NULL,
	"face_cpu_pct" double precision,
	"face_mem_bytes" bigint,
	"engine_cpu_pct" double precision,
	"engine_mem_bytes" bigint,
	"total_cpu_pct" double precision DEFAULT 0 NOT NULL,
	"total_mem_bytes" bigint DEFAULT 0 NOT NULL,
	"disk_pct" double precision
);
--> statement-breakpoint
CREATE TABLE "traffic_buckets" (
	"id" serial PRIMARY KEY NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"path" text NOT NULL,
	"kind" text NOT NULL,
	"status_class" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"bytes_out" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "resource_samples_at_idx" ON "resource_samples" USING btree ("sampled_at");--> statement-breakpoint
CREATE UNIQUE INDEX "traffic_buckets_unique" ON "traffic_buckets" USING btree ("bucket_start","path","kind","status_class");--> statement-breakpoint
CREATE INDEX "traffic_buckets_start_idx" ON "traffic_buckets" USING btree ("bucket_start");