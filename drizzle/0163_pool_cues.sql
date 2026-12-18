CREATE TABLE "pool_cues_owned" (
	"user_id" uuid NOT NULL,
	"cue_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"equipped" boolean DEFAULT false NOT NULL,
	CONSTRAINT "pool_cues_owned_user_id_cue_id_pk" PRIMARY KEY("user_id","cue_id")
);
--> statement-breakpoint
ALTER TABLE "pool_cues_owned" ADD CONSTRAINT "pool_cues_owned_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;