ALTER TABLE "greedy_bets" ADD COLUMN "payout" integer;--> statement-breakpoint
ALTER TABLE "greedy_rounds" ADD COLUMN "cards" jsonb;