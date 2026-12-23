-- Launch reset (LAUNCH.md items 1 to 5b), generated from LAUNCH.md 2026-12-23. Run once, API stopped:
--   $DC exec -T postgres psql -U voya voya -v ON_ERROR_STOP=1 < scripts/launch-reset.sql 2>&1 | tee /root/launch-reset.log
-- Each wipe is its own transaction; ON_ERROR_STOP stops at the first error, leaving later items untouched.
\set ON_ERROR_STOP on

\echo '===== item 1 ====='
-- count: how many wallets and how much goes
SELECT 'coins' AS what, count(*) AS users, coalesce(sum(balance), 0) AS total FROM wallet_accounts WHERE balance > 0
UNION ALL
SELECT 'diamonds', count(*), coalesce(sum(balance), 0) FROM diamond_accounts WHERE balance > 0;

-- the wipe: all or nothing
BEGIN;
INSERT INTO wallet_ledger (user_id, entry_type, amount, reference_type, reference_id)
  SELECT user_id, 'LAUNCH_RESET', -balance, 'LAUNCH', 'launch-reset' FROM wallet_accounts WHERE balance > 0;
UPDATE wallet_accounts SET balance = 0, version = version + 1 WHERE balance > 0;
INSERT INTO diamond_ledger (user_id, entry_type, amount, reference_type, reference_id)
  SELECT user_id, 'LAUNCH_RESET', -balance, 'LAUNCH', 'launch-reset' FROM diamond_accounts WHERE balance > 0;
UPDATE diamond_accounts SET balance = 0 WHERE balance > 0;
COMMIT;

-- check: both lines must say 0 users
SELECT 'coins left', count(*) FROM wallet_accounts WHERE balance > 0
UNION ALL
SELECT 'diamonds left', count(*) FROM diamond_accounts WHERE balance > 0;

\echo '===== item 1b ====='
-- count
SELECT 'seller wallets' AS what, count(*) AS rows, coalesce(sum(balance), 0) AS total FROM coin_sellers WHERE balance > 0
UNION ALL SELECT 'salary pools open', count(*), coalesce(sum(earned), 0) FROM host_months WHERE settled_at IS NULL AND (earned > 0 OR converted > 0)
UNION ALL SELECT 'cash (paise)', count(*), coalesce(sum(balance_paise), 0) FROM cash_accounts WHERE balance_paise > 0
UNION ALL SELECT 'withdrawals pending (paise)', count(*), coalesce(sum(amount_paise), 0) FROM withdrawals WHERE status = 'PENDING';

-- the wipe: all or nothing
BEGIN;
INSERT INTO seller_ledger (seller_id, kind, amount, actor_id)
  SELECT user_id, 'LAUNCH_RESET', -balance, user_id FROM coin_sellers WHERE balance > 0;
UPDATE coin_sellers SET balance = 0 WHERE balance > 0;
UPDATE host_months SET earned = 0, converted = 0 WHERE settled_at IS NULL AND (earned > 0 OR converted > 0);
INSERT INTO cash_ledger (user_id, kind, amount_paise, reference_type, reference_id)
  SELECT user_id, 'LAUNCH_RESET', -balance_paise, 'LAUNCH', 'launch-reset' FROM cash_accounts WHERE balance_paise > 0;
UPDATE cash_accounts SET balance_paise = 0 WHERE balance_paise > 0;
UPDATE withdrawals SET status = 'REJECTED', note = 'Launch reset', decided_at = now() WHERE status = 'PENDING';
COMMIT;

-- check: every line must be 0
SELECT 'seller wallets left' AS what, count(*) FROM coin_sellers WHERE balance > 0
UNION ALL SELECT 'salary pools left', count(*) FROM host_months WHERE settled_at IS NULL AND (earned > 0 OR converted > 0)
UNION ALL SELECT 'cash left', count(*) FROM cash_accounts WHERE balance_paise > 0
UNION ALL SELECT 'withdrawals pending', count(*) FROM withdrawals WHERE status = 'PENDING';

\echo '===== item 2 ====='
-- count: how many items from how many users
SELECT count(*) AS items, count(DISTINCT uc.user_id) AS users
FROM user_cosmetics uc
WHERE uc.from_role IS NULL AND EXISTS (
  SELECT 1 FROM wallet_ledger l WHERE l.user_id = uc.user_id AND l.entry_type = 'MALL_PURCHASE'
    AND l.reference_type = 'COSMETIC' AND l.reference_id = uc.cosmetic_id);

-- the removal: all or nothing
BEGIN;
CREATE TEMP TABLE launch_mall ON COMMIT DROP AS
  SELECT uc.user_id, uc.cosmetic_id FROM user_cosmetics uc
  WHERE uc.from_role IS NULL AND EXISTS (
    SELECT 1 FROM wallet_ledger l WHERE l.user_id = uc.user_id AND l.entry_type = 'MALL_PURCHASE'
      AND l.reference_type = 'COSMETIC' AND l.reference_id = uc.cosmetic_id);
UPDATE users u SET
  avatar_frame_id = CASE WHEN (u.id, u.avatar_frame_id) IN (SELECT user_id, cosmetic_id FROM launch_mall) THEN NULL ELSE u.avatar_frame_id END,
  card_decor_id   = CASE WHEN (u.id, u.card_decor_id)   IN (SELECT user_id, cosmetic_id FROM launch_mall) THEN NULL ELSE u.card_decor_id END,
  chat_bubble_id  = CASE WHEN (u.id, u.chat_bubble_id)  IN (SELECT user_id, cosmetic_id FROM launch_mall) THEN NULL ELSE u.chat_bubble_id END,
  entry_effect_id = CASE WHEN (u.id, u.entry_effect_id) IN (SELECT user_id, cosmetic_id FROM launch_mall) THEN NULL ELSE u.entry_effect_id END,
  seat_skin_id    = CASE WHEN (u.id, u.seat_skin_id)    IN (SELECT user_id, cosmetic_id FROM launch_mall) THEN NULL ELSE u.seat_skin_id END
WHERE u.id IN (SELECT user_id FROM launch_mall);
UPDATE rooms r SET background_item_id = NULL
WHERE (r.host_user_id, r.background_item_id) IN (SELECT user_id, cosmetic_id FROM launch_mall);
DELETE FROM user_cosmetics uc USING launch_mall m WHERE uc.user_id = m.user_id AND uc.cosmetic_id = m.cosmetic_id;
COMMIT;

-- check: must be 0
SELECT count(*) AS mall_items_left FROM user_cosmetics uc
WHERE uc.from_role IS NULL AND EXISTS (
  SELECT 1 FROM wallet_ledger l WHERE l.user_id = uc.user_id AND l.entry_type = 'MALL_PURCHASE'
    AND l.reference_type = 'COSMETIC' AND l.reference_id = uc.cosmetic_id);

-- count
SELECT count(*) AS cues, count(DISTINCT user_id) AS users FROM pool_cues_owned;

-- the removal
DELETE FROM pool_cues_owned;

-- check: must be 0
SELECT count(*) AS cues_left FROM pool_cues_owned;

\echo '===== item 3 ====='
-- count: what gets reset (look at the recharges by provider: anything GOOGLE is real money and stays)
SELECT 'levels' AS what, count(*) FROM users WHERE xp > 0
UNION ALL SELECT 'svip prizes running', count(*) FROM svip_grants WHERE expires_at > now()
UNION ALL SELECT 'special ids', count(*) FROM users WHERE special_id IS NOT NULL
UNION ALL SELECT 'special id vouchers open', count(*) FROM special_id_vouchers WHERE approved_at IS NULL
UNION ALL SELECT 'recharges ' || provider, count(*) FROM recharges WHERE status = 'SUCCESS' GROUP BY provider;

-- the reset: all or nothing
BEGIN;
UPDATE recharges SET status = 'FREE_PERIOD' WHERE status = 'SUCCESS' AND provider <> 'GOOGLE';
UPDATE svip_grants SET expires_at = now() WHERE expires_at > now();
DELETE FROM special_id_vouchers WHERE approved_at IS NULL;
UPDATE users SET xp = 0, special_id = NULL, special_id_expires_at = NULL, seat_medal_tier = NULL
WHERE xp > 0 OR special_id IS NOT NULL OR seat_medal_tier IS NOT NULL;
COMMIT;

-- check: every line must be 0 (svip: users still on a tier above 0)
SELECT 'levels left' AS what, count(*) FROM users WHERE xp > 0
UNION ALL SELECT 'special ids left', count(*) FROM users WHERE special_id IS NOT NULL
UNION ALL SELECT 'svip prizes left', count(*) FROM svip_grants WHERE expires_at > now()
UNION ALL SELECT 'free recharges still counted', count(*) FROM recharges WHERE status = 'SUCCESS' AND provider <> 'GOOGLE';

\echo '===== item 4 ====='
-- count
SELECT 'gift bag' AS what, count(*) AS rows, coalesce(sum(count), 0) AS total FROM gift_bag WHERE count > 0
UNION ALL SELECT 'gift history', count(*), coalesce(sum(coins_debited), 0) FROM gift_transactions
UNION ALL SELECT 'lucky gift sends', count(*), coalesce(sum(cost), 0) FROM lucky_gift_sends
UNION ALL SELECT 'gift wall lights', count(*), 0 FROM gift_lightups
UNION ALL SELECT 'cp couples with points', count(*), coalesce(sum(intimacy), 0) FROM cp_pairs WHERE intimacy > 0
UNION ALL SELECT 'past room visits', count(*), 0 FROM room_participants WHERE left_at IS NOT NULL
UNION ALL SELECT 'room task points', count(*), coalesce(sum(points), 0) FROM task_claims WHERE points > 0 AND subject_id IN (SELECT id FROM rooms)
UNION ALL SELECT 'family level rewards this month', count(*), 0 FROM family_level_grants WHERE month = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');

-- the reset: all or nothing
BEGIN;
DELETE FROM gift_bag;
TRUNCATE gift_transactions, lucky_gift_sends RESTART IDENTITY;
DELETE FROM gift_lightups;
DELETE FROM cp_points_daily;
UPDATE cp_pairs SET intimacy = 0 WHERE intimacy > 0;
DELETE FROM room_participants WHERE left_at IS NOT NULL;
UPDATE room_participants SET created_at = now() WHERE left_at IS NULL;
UPDATE task_claims SET points = 0 WHERE points > 0 AND subject_id IN (SELECT id FROM rooms);
DELETE FROM family_level_grants WHERE month = to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM');
COMMIT;

-- check: every line must be 0
SELECT 'gift bag left' AS what, count(*) FROM gift_bag
UNION ALL SELECT 'gift history left', count(*) FROM gift_transactions
UNION ALL SELECT 'lucky sends left', count(*) FROM lucky_gift_sends
UNION ALL SELECT 'gift wall left', count(*) FROM gift_lightups
UNION ALL SELECT 'cp points left', count(*) FROM cp_pairs WHERE intimacy > 0
UNION ALL SELECT 'past visits left', count(*) FROM room_participants WHERE left_at IS NOT NULL
UNION ALL SELECT 'room task points left', count(*) FROM task_claims WHERE points > 0 AND subject_id IN (SELECT id FROM rooms);

\echo '===== item 5 ====='
-- count: rows that go, and the space they take
SELECT relname AS t, n_live_tup AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
FROM pg_stat_user_tables
WHERE relname IN ('wallet_ledger','diamond_ledger','seller_ledger','cash_ledger','recharges','admin_grants',
  'admin_deductions','withdrawals','host_months','salary_lines','salary_runs','room_rewards','event_payouts',
  'mic_sessions','word_hits','lucky_pockets','lucky_pocket_grabs','greedy_rounds','greedy_bets','rocket_rounds',
  'rocket_bets','goat_runs')
ORDER BY pg_total_relation_size(relid) DESC;
SELECT pg_size_pretty(pg_database_size(current_database())) AS database_before;

-- the wipe: all or nothing
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM wallet_accounts WHERE balance <> 0 OR ledger_total <> 0)
     OR EXISTS (SELECT 1 FROM coin_sellers WHERE balance <> 0 OR ledger_total <> 0) THEN
    RAISE EXCEPTION 'run items 1 and 1b first: some wallet is not 0';
  END IF;
END $$;
TRUNCATE wallet_ledger, diamond_ledger, seller_ledger, cash_ledger, recharges, admin_grants, admin_deductions,
  withdrawals, host_months, salary_lines, salary_runs, room_rewards, event_payouts, mic_sessions, word_hits,
  lucky_pocket_grabs, lucky_pockets, greedy_bets, greedy_rounds, rocket_bets, rocket_rounds, goat_runs
  RESTART IDENTITY;
COMMIT;
VACUUM (ANALYZE) room_participants, users, cp_pairs, task_claims;

-- check: 0 rows left, the ledger guard still on (both 'O'), and the new database size
SELECT (SELECT count(*) FROM wallet_ledger) + (SELECT count(*) FROM seller_ledger) + (SELECT count(*) FROM diamond_ledger)
     + (SELECT count(*) FROM recharges) + (SELECT count(*) FROM greedy_bets) + (SELECT count(*) FROM rocket_bets) AS rows_left;
SELECT tgname, tgenabled FROM pg_trigger WHERE tgname IN ('wallet_ledger_immutable', 'seller_ledger_immutable');
SELECT pg_size_pretty(pg_database_size(current_database())) AS database_after;

\echo '===== item 5b ====='
-- count
SELECT relname AS t, n_live_tup AS rows FROM pg_stat_user_tables
WHERE relname IN ('chat_messages','room_kicks','room_chat_mutes','reports','profile_visits','live_pks','horn_stats',
  'support_messages','support_threads','notices','events','task_claims','checkin_claims','family_level_grants',
  'otp_codes','special_id_vouchers','svip_grants','gift_changes','referrals','user_badges','user_cosmetics')
ORDER BY n_live_tup DESC;

-- the wipe: all or nothing
BEGIN;
TRUNCATE chat_messages, room_kicks, room_chat_mutes, reports, profile_visits, live_pks, horn_stats,
  support_messages, support_threads, notices, event_payouts, events, task_claims, checkin_claims,
  family_level_grants, otp_codes, special_id_vouchers, svip_grants, gift_changes, referrals RESTART IDENTITY;
DELETE FROM user_badges
WHERE badge_id NOT IN ('agency_owner', 'coin_seller', 'sub_seller')
  AND badge_id NOT IN (SELECT badge_id FROM team_looks WHERE badge_id IS NOT NULL)
  AND badge_id NOT IN (SELECT badge_id FROM staff_roles WHERE badge_id IS NOT NULL);
UPDATE users u SET
  avatar_frame_id = CASE WHEN EXISTS (SELECT 1 FROM user_cosmetics c WHERE c.user_id = u.id AND c.cosmetic_id = u.avatar_frame_id AND c.from_role IS NOT NULL) THEN u.avatar_frame_id END,
  card_decor_id = NULL, chat_bubble_id = NULL, entry_effect_id = NULL, seat_skin_id = NULL
WHERE avatar_frame_id IS NOT NULL OR card_decor_id IS NOT NULL OR chat_bubble_id IS NOT NULL OR entry_effect_id IS NOT NULL OR seat_skin_id IS NOT NULL;
UPDATE rooms SET background_item_id = NULL WHERE background_item_id IS NOT NULL;
DELETE FROM user_cosmetics WHERE from_role IS NULL;
UPDATE cp_proposals SET status = 'EXPIRED' WHERE status = 'PENDING';
COMMIT;

-- check: every line 0
SELECT 'chat left' AS what, count(*) FROM chat_messages
UNION ALL SELECT 'notices left', count(*) FROM notices
UNION ALL SELECT 'events left', count(*) FROM events
UNION ALL SELECT 'given items left', count(*) FROM user_cosmetics WHERE from_role IS NULL
UNION ALL SELECT 'cp proposals waiting', count(*) FROM cp_proposals WHERE status = 'PENDING';
