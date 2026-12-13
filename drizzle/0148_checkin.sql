CREATE TABLE "checkin_claims" (
	"user_id" uuid NOT NULL,
	"day" integer NOT NULL,
	"claimed_on" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkin_claims_user_id_day_pk" PRIMARY KEY("user_id","day")
);
--> statement-breakpoint
CREATE TABLE "checkin_days" (
	"day" integer PRIMARY KEY NOT NULL,
	"rewards" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "checkin_claims" ADD CONSTRAINT "checkin_claims_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkin_claims_user_date" ON "checkin_claims" USING btree ("user_id","claimed_on");--> statement-breakpoint
-- Starting rewards (coins only). Change them, or add badges/items/SVIP, in the admin panel > Check-in.
INSERT INTO "checkin_days" ("day", "rewards") VALUES
(1, '[{"type":"COINS","amount":100}]'), (2, '[{"type":"COINS","amount":200}]'), (3, '[{"type":"COINS","amount":300}]'),
(4, '[{"type":"COINS","amount":400}]'), (5, '[{"type":"COINS","amount":500}]'), (6, '[{"type":"COINS","amount":600}]'),
(7, '[{"type":"COINS","amount":1000}]')
ON CONFLICT DO NOTHING;
