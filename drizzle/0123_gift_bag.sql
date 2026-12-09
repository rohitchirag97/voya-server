CREATE TABLE "gift_bag" (
	"user_id" uuid NOT NULL,
	"gift_id" text NOT NULL,
	"count" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gift_bag_user_id_gift_id_pk" PRIMARY KEY("user_id","gift_id"),
	CONSTRAINT "gift_bag_count" CHECK ("gift_bag"."count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "gift_transactions" ADD COLUMN "from_bag" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gift_bag" ADD CONSTRAINT "gift_bag_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gift_bag" ADD CONSTRAINT "gift_bag_gift_id_gift_catalog_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."gift_catalog"("id") ON DELETE no action ON UPDATE no action;