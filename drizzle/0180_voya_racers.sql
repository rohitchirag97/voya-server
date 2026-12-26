CREATE TABLE "race_garages" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"points" integer DEFAULT 0 NOT NULL,
	"day_points" integer DEFAULT 0 NOT NULL,
	"day" text DEFAULT '' NOT NULL,
	"cars" jsonb DEFAULT '{"sprinter":{"engine":0,"tyres":0,"brakes":0,"body":0}}'::jsonb NOT NULL,
	"car" text DEFAULT 'sprinter' NOT NULL,
	"color" integer DEFAULT 0 NOT NULL,
	"races" integer DEFAULT 0 NOT NULL,
	"wins" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "race" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "race_garages" ADD CONSTRAINT "race_garages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;