CREATE TABLE "goat_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"level" text NOT NULL,
	"amount" bigint NOT NULL,
	"lane" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"payout" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "goat_runs" ADD CONSTRAINT "goat_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "goat_runs_one_open" ON "goat_runs" USING btree ("user_id") WHERE "goat_runs"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "goat_runs_user" ON "goat_runs" USING btree ("user_id","created_at");