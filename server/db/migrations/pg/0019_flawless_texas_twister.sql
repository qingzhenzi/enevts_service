ALTER TABLE "resource_samples" ADD COLUMN "control_cpu_max_pct" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "control_mem_max_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "face_cpu_max_pct" double precision;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "face_mem_max_bytes" bigint;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "engine_cpu_max_pct" double precision;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "engine_mem_max_bytes" bigint;--> statement-breakpoint
ALTER TABLE "resource_samples" ADD COLUMN "total_cpu_max_pct" double precision DEFAULT 0 NOT NULL;