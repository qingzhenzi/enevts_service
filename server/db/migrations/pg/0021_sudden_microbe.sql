CREATE TABLE "person_marks" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"date_key" text NOT NULL,
	"slot_key" text DEFAULT '' NOT NULL,
	"slot_label" text,
	"reason" text NOT NULL,
	"note" text,
	"created_by_id" integer,
	"created_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "person_marks" ADD CONSTRAINT "person_marks_person_id_persons_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."persons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "person_marks_person_date_slot_unique" ON "person_marks" USING btree ("person_id","date_key","slot_key");--> statement-breakpoint
CREATE INDEX "person_marks_person_date_idx" ON "person_marks" USING btree ("person_id","date_key");