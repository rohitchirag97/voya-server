ALTER TABLE "host_months" ADD COLUMN "rewards" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Room rewards already in January's open pools, if this is deployed after the first Monday payout. Paid months stay as they were.
UPDATE "host_months" h SET "rewards" = least(h."earned", r.total)
FROM (SELECT "user_id", sum("amount") AS total FROM "diamond_ledger" WHERE "entry_type" = 'HOST_ROOM_REWARD' AND "created_at" >= '2027-01-01 00:00+05:30' GROUP BY "user_id") r
WHERE r."user_id" = h."user_id" AND h."month" = '2027-01-01' AND h."settled_at" IS NULL;
