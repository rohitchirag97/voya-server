CREATE TYPE "public"."team_role" AS ENUM('SUPER_ADMIN', 'ADMIN', 'BD', 'AGENCY', 'COIN_SELLER');--> statement-breakpoint
CREATE TYPE "public"."team_status" AS ENUM('PENDING', 'APPROVED');--> statement-breakpoint
CREATE TABLE "team_looks" (
	"role" "team_role" PRIMARY KEY NOT NULL,
	"badge_id" text,
	"frame_id" text
);
--> statement-breakpoint
CREATE TABLE "team_members" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"role" "team_role" NOT NULL,
	"parent_id" uuid,
	"status" "team_status" DEFAULT 'PENDING' NOT NULL,
	"agency_name" text,
	"added_by" uuid NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "team_looks" ADD CONSTRAINT "team_looks_badge_id_badges_id_fk" FOREIGN KEY ("badge_id") REFERENCES "public"."badges"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_looks" ADD CONSTRAINT "team_looks_frame_id_cosmetics_id_fk" FOREIGN KEY ("frame_id") REFERENCES "public"."cosmetics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_parent_id_users_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "team_members_parent" ON "team_members" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "team_members_status" ON "team_members" USING btree ("status");