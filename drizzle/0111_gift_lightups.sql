CREATE TABLE "gift_lightups" (
	"recipient_id" uuid NOT NULL,
	"gift_id" text NOT NULL,
	"sender_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gift_lightups_recipient_id_gift_id_pk" PRIMARY KEY("recipient_id","gift_id")
);
--> statement-breakpoint
ALTER TABLE "gift_lightups" ADD CONSTRAINT "gift_lightups_recipient_id_users_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gift_lightups" ADD CONSTRAINT "gift_lightups_gift_id_gift_catalog_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."gift_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gift_lightups" ADD CONSTRAINT "gift_lightups_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;