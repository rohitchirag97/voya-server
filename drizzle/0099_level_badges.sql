CREATE TABLE "level_badges" (
	"level" integer PRIMARY KEY NOT NULL,
	"art" text NOT NULL,
	"w" integer NOT NULL,
	"h" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "level_badge_level" CHECK ("level_badges"."level" between 1 and 1000)
);
