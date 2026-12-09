CREATE TABLE "cp_entry_effects" (
	"level" integer PRIMARY KEY NOT NULL,
	"svga" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cp_entry_level" CHECK ("cp_entry_effects"."level" between 1 and 15)
);
