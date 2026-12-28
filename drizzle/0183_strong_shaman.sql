ALTER TABLE "support_threads" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "support_threads" ADD COLUMN "resolved_by" uuid;--> statement-breakpoint
ALTER TABLE "support_threads" ADD CONSTRAINT "support_threads_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;