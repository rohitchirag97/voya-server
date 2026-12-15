CREATE TABLE "admin_deductions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"coins" bigint DEFAULT 0 NOT NULL,
	"badge_id" text,
	"cosmetic_id" text,
	"reason" text NOT NULL,
	"deducted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "admin_deductions" ADD CONSTRAINT "admin_deductions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_deductions" ADD CONSTRAINT "admin_deductions_deducted_by_users_id_fk" FOREIGN KEY ("deducted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_deductions_user" ON "admin_deductions" USING btree ("user_id","id");