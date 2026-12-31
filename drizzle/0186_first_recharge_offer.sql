CREATE TABLE "first_recharge_bonuses" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"device_id" text NOT NULL,
	"recharge_id" uuid NOT NULL,
	"coins" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "first_recharge_bonuses_device_id_unique" UNIQUE("device_id")
);
--> statement-breakpoint
ALTER TABLE "first_recharge_bonuses" ADD CONSTRAINT "first_recharge_bonuses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "first_recharge_bonuses" ADD CONSTRAINT "first_recharge_bonuses_recharge_id_recharges_id_fk" FOREIGN KEY ("recharge_id") REFERENCES "public"."recharges"("id") ON DELETE no action ON UPDATE no action;