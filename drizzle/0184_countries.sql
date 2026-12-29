CREATE TABLE "countries" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"id_prefix" integer NOT NULL,
	"last_id" bigint,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "countries_id_prefix_unique" UNIQUE("id_prefix"),
	CONSTRAINT "countries_code" CHECK ("countries"."code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "countries_id_prefix" CHECK ("countries"."id_prefix" between 10 and 99)
);
--> statement-breakpoint
INSERT INTO "countries" ("code", "name", "id_prefix", "last_id") VALUES ('IN', 'India', 63, NULL), ('PK', 'Pakistan', 92, 920000000), ('BD', 'Bangladesh', 88, 880000000);
--> statement-breakpoint
DROP INDEX "rooms_pin_slot_unique";--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "country" text DEFAULT 'IN' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_country_countries_code_fk" FOREIGN KEY ("country") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_country_countries_code_fk" FOREIGN KEY ("country") REFERENCES "public"."countries"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rooms_pin_slot_unique" ON "rooms" USING btree ("country","pin_slot") WHERE "rooms"."pin_slot" is not null;--> statement-breakpoint
-- Existing accounts: the phone's country code says where they're from; Google-only accounts choose in the app.
UPDATE "users" SET "country" = CASE WHEN "phone" LIKE '+91%' THEN 'IN' WHEN "phone" LIKE '+92%' THEN 'PK' ELSE 'BD' END WHERE "phone" LIKE '+91%' OR "phone" LIKE '+92%' OR "phone" LIKE '+880%';
--> statement-breakpoint
UPDATE "rooms" SET "country" = u."country" FROM "users" u WHERE u."id" = "rooms"."host_user_id" AND u."country" IN ('PK', 'BD') AND NOT "rooms"."official";
