CREATE TABLE "cp_backdrops" (
	"from_level" integer PRIMARY KEY NOT NULL,
	"svga" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cp_backdrop_level" CHECK ("cp_backdrops"."from_level" between 1 and 15)
);
--> statement-breakpoint
INSERT INTO "cp_backdrops" ("from_level", "svga") VALUES
  (1, 'games/fx/cp/backdrop-1.svga'),
  (5, 'games/fx/cp/backdrop-2.svga'),
  (10, 'games/fx/cp/backdrop-3.svga'),
  (15, 'games/fx/cp/backdrop-4.svga')
ON CONFLICT DO NOTHING;
