ALTER TABLE "checkin_events" ADD COLUMN "direction" text;--> statement-breakpoint
CREATE INDEX "checkin_events_direction_occurred_idx" ON "checkin_events" USING btree ("direction","occurred_at");