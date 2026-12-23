CREATE TABLE "join_bonuses" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"coins" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "join_bonuses_device_id_unique" UNIQUE("device_id")
);
--> statement-breakpoint
ALTER TABLE "join_bonuses" ADD CONSTRAINT "join_bonuses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;