ALTER TABLE "songs" ADD COLUMN "uploaded_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "song_uploader" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "songs" ADD CONSTRAINT "songs_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;