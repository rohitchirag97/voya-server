CREATE TABLE "room_rewards" (
	"week" date NOT NULL,
	"room_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"gift_coins" bigint NOT NULL,
	"reward_coins" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "room_rewards_week_room_id_pk" PRIMARY KEY("week","room_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "salary_in_coins" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "room_rewards" ADD CONSTRAINT "room_rewards_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_rewards" ADD CONSTRAINT "room_rewards_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;