CREATE TABLE "family_level_grants" (
	"user_id" uuid NOT NULL,
	"month" text NOT NULL,
	"level" integer NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "family_level_grants_user_id_month_level_pk" PRIMARY KEY("user_id","month","level")
);
--> statement-breakpoint
CREATE TABLE "family_levels" (
	"level" integer PRIMARY KEY NOT NULL,
	"tier" text NOT NULL,
	"step" integer NOT NULL,
	"min_points" bigint NOT NULL,
	"max_members" integer NOT NULL,
	"max_admins" integer NOT NULL,
	"art" text,
	"rewards" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "family_level_grants" ADD CONSTRAINT "family_level_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Starting steps (points = coins gifted by members this month). Change them in the admin panel > Family levels.
INSERT INTO "family_levels" ("level", "tier", "step", "min_points", "max_members", "max_admins") VALUES
(1, 'BRONZE', 1, 0, 50, 2), (2, 'BRONZE', 2, 50000, 60, 2), (3, 'BRONZE', 3, 150000, 70, 2), (4, 'BRONZE', 4, 300000, 80, 3), (5, 'BRONZE', 5, 500000, 90, 3),
(6, 'SILVER', 1, 1000000, 100, 3), (7, 'SILVER', 2, 2000000, 120, 4), (8, 'SILVER', 3, 3500000, 140, 4), (9, 'SILVER', 4, 5000000, 160, 5), (10, 'SILVER', 5, 7500000, 180, 5),
(11, 'GOLD', 1, 10000000, 200, 5), (12, 'GOLD', 2, 15000000, 240, 6), (13, 'GOLD', 3, 22000000, 280, 6), (14, 'GOLD', 4, 30000000, 320, 7), (15, 'GOLD', 5, 40000000, 360, 7),
(16, 'PLATINUM', 1, 50000000, 400, 8), (17, 'PLATINUM', 2, 65000000, 425, 8), (18, 'PLATINUM', 3, 80000000, 450, 9), (19, 'PLATINUM', 4, 100000000, 475, 9), (20, 'PLATINUM', 5, 125000000, 500, 10)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "staff_roles" SET "permissions" = "permissions" || '["families.manage"]'::jsonb WHERE "id" = 'ADMIN';
