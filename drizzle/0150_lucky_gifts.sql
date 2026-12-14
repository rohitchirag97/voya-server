CREATE TABLE "lucky_gift_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sender_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"gift_id" text NOT NULL,
	"recipient_ids" uuid[] NOT NULL,
	"quantity" integer NOT NULL,
	"cost" integer NOT NULL,
	"win" integer NOT NULL,
	"best" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gift_catalog" ADD COLUMN "lucky" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "lucky_gift_sends" ADD CONSTRAINT "lucky_gift_sends_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_gift_sends" ADD CONSTRAINT "lucky_gift_sends_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lucky_gift_sends" ADD CONSTRAINT "lucky_gift_sends_gift_id_gift_catalog_id_fk" FOREIGN KEY ("gift_id") REFERENCES "public"."gift_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "lucky_gift_sends_key" ON "lucky_gift_sends" USING btree ("sender_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "lucky_gift_sends_sender" ON "lucky_gift_sends" USING btree ("sender_id","created_at");--> statement-breakpoint
-- Lucky gifts tab (first in the gift box) and three starter gifts; art, prices and the tick box are editable in the panel.
INSERT INTO "gift_categories" ("name", "sort_order") VALUES ('Lucky', 0);--> statement-breakpoint
INSERT INTO "gift_catalog" ("id", "name", "asset_url", "coin_price", "max_quantity", "sort_order", "svg", "animation", "lucky", "category_id") VALUES
  ('lucky_clover', 'Lucky Clover', 'gifts/lucky_clover.svg', 10, 99, 1, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><radialGradient id="lc" cx="0.35" cy="0.3" r="0.8"><stop offset="0" stop-color="#8CF5A0"/><stop offset="1" stop-color="#169B45"/></radialGradient></defs><path d="M50 52 C54 70 58 82 66 94" stroke="#127A37" stroke-width="5" fill="none" stroke-linecap="round"/><g fill="url(#lc)"><circle cx="38" cy="30" r="15"/><circle cx="62" cy="30" r="15"/><circle cx="38" cy="54" r="15"/><circle cx="62" cy="54" r="15"/></g><circle cx="50" cy="42" r="6" fill="#FFD84D"/><ellipse cx="33" cy="24" rx="5" ry="3" fill="#fff" opacity="0.5"/></svg>', NULL, true, (SELECT max("id") FROM "gift_categories" WHERE "name" = 'Lucky')),
  ('lucky_horseshoe', 'Lucky Horseshoe', 'gifts/lucky_horseshoe.svg', 100, 99, 2, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="lh" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFE69A"/><stop offset="1" stop-color="#E0A21B"/></linearGradient></defs><path d="M26 90 L22 46 A28 28 0 0 1 78 46 L74 90 L60 90 L63 48 A13 13 0 0 0 37 48 L40 90 Z" fill="url(#lh)" stroke="#B07A10" stroke-width="2"/><g fill="#B07A10"><circle cx="27" cy="78" r="2.5"/><circle cx="25" cy="60" r="2.5"/><circle cx="73" cy="78" r="2.5"/><circle cx="75" cy="60" r="2.5"/><circle cx="34" cy="30" r="2.5"/><circle cx="66" cy="30" r="2.5"/></g><path d="M50 8 l3 7 7 1 -5 5 1 7 -6 -3 -6 3 1 -7 -5 -5 7 -1 z" fill="#fff"/></svg>', NULL, true, (SELECT max("id") FROM "gift_categories" WHERE "name" = 'Lucky')),
  ('lucky_lantern', 'Lucky Lantern', 'gifts/lucky_lantern.svg', 1000, 99, 3, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><radialGradient id="ll" cx="0.4" cy="0.35" r="0.75"><stop offset="0" stop-color="#FFB15C"/><stop offset="1" stop-color="#D4202E"/></radialGradient></defs><path d="M50 4 V14" stroke="#B07A10" stroke-width="3"/><rect x="36" y="12" width="28" height="8" rx="3" fill="#FFC94D"/><ellipse cx="50" cy="50" rx="32" ry="30" fill="url(#ll)"/><path d="M50 20 C38 30 38 70 50 80 M50 20 C62 30 62 70 50 80 M22 50 H78" stroke="#FFC94D" stroke-width="2" fill="none" opacity="0.8"/><rect x="36" y="78" width="28" height="8" rx="3" fill="#FFC94D"/><path d="M44 86 V97 M50 86 V99 M56 86 V97" stroke="#FFC94D" stroke-width="3" stroke-linecap="round"/><ellipse cx="38" cy="36" rx="7" ry="4" fill="#fff" opacity="0.4"/></svg>', NULL, true, (SELECT max("id") FROM "gift_categories" WHERE "name" = 'Lucky'))
ON CONFLICT ("id") DO NOTHING;