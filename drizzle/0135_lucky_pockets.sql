CREATE TYPE "public"."lucky_pocket_status" AS ENUM('OPEN', 'EMPTY', 'REFUNDED');--> statement-breakpoint
CREATE TABLE "lucky_pocket_grabs" (
	"pocket_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lucky_pocket_grabs_pocket_id_user_id_pk" PRIMARY KEY("pocket_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "lucky_pockets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"room_id" uuid NOT NULL,
	"sender_id" uuid NOT NULL,
	"coins" integer NOT NULL,
	"shares" integer NOT NULL,
	"left" jsonb NOT NULL,
	"status" "lucky_pocket_status" DEFAULT 'OPEN' NOT NULL,
	"idempotency_key" text NOT NULL,
	"opens_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lucky_pocket_grabs" ADD CONSTRAINT "lucky_pocket_grabs_pocket_id_lucky_pockets_id_fk" FOREIGN KEY ("pocket_id") REFERENCES "public"."lucky_pockets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_pocket_grabs" ADD CONSTRAINT "lucky_pocket_grabs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_pockets" ADD CONSTRAINT "lucky_pockets_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_pockets" ADD CONSTRAINT "lucky_pockets_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lucky_pockets_key" ON "lucky_pockets" USING btree ("sender_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "lucky_pockets_open_room" ON "lucky_pockets" USING btree ("room_id") WHERE "lucky_pockets"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "lucky_pockets_open_expiry" ON "lucky_pockets" USING btree ("expires_at") WHERE "lucky_pockets"."status" = 'OPEN';