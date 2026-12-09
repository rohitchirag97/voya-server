ALTER TABLE "diamond_accounts" ALTER COLUMN "balance" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "diamond_ledger" ALTER COLUMN "amount" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "host_months" ALTER COLUMN "earned" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "host_months" ALTER COLUMN "converted" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "room_rewards" ALTER COLUMN "reward_coins" SET DATA TYPE bigint;