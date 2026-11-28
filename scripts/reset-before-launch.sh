#!/bin/sh
# Pre-launch reset: wipes all test activity and gives everyone a clean start, keeping user profiles and the app's setup.
# Run ON THE VPS from /opt/voya-server:
#
#   sh scripts/reset-before-launch.sh                  # rooms are kept (activity cleared)
#   sh scripts/reset-before-launch.sh --wipe-rooms     # rooms are deleted too
#   sh scripts/reset-before-launch.sh --test           # rehearsal on a throwaway copy of the database; live data untouched
#
# KEPT: user profiles (name, photo, bio, gender, birthday, hometown, interests, covers, phone/Google login, profile ID,
#   staff role, bans), sign-in sessions (nobody is logged out), payout details, staff roles, levels table, gifts and gift
#   tabs, badges, cosmetics, SVIP designs, splash screens, feature switches, karaoke songs, events, notices, agencies and
#   their hosts, coin sellers (stock set to 0), room admins.
# RESET TO ZERO: coins (wallets, seller stock), diamonds, cash, XP/level (everyone Lv 0), SVIP (it comes from recharges).
# WIPED: chat and DMs, gifts sent, recharges, all coin/diamond/cash/seller ledgers, game rounds and bets, salaries and
#   withdrawals, mic time, PKs, CP couples and proposals, follows, blocks, families, posts with likes and comments,
#   profile likes and visits, owned items (frames, bubbles, entry effects, badges, special IDs and vouchers, SVIP grants),
#   task claims, support chats, reports, event payouts, admin coin grants, OTP codes; rooms' visitors, kicks, seats in use
#   and every room mode (games, karaoke, video, PK).
# Uploaded files (post photos, recordings) are left on disk; they're just no longer referenced.
set -eu

WIPE_ROOMS=0
TEST=0
for a in "$@"; do
  case "$a" in
    --wipe-rooms) WIPE_ROOMS=1 ;;
    --test) TEST=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

DC="docker compose -f docker-compose.prod.yml --env-file .env.production"
DB=voya
[ "$TEST" = 1 ] && DB=voya_reset_test
PSQL="$DC exec -T postgres psql -U voya -v ON_ERROR_STOP=1"

counts() {
  $PSQL -d "$1" -tA -c "select 'users ' || (select count(*) from users) || ' · rooms ' || (select count(*) from rooms) || ' · coins in wallets ' || (select coalesce(sum(balance),0) from wallet_accounts) || ' · ledger rows ' || (select count(*) from wallet_ledger) || ' · chat ' || (select count(*) from chat_messages) || ' · follows ' || (select count(*) from follows) || ' · max level xp ' || (select coalesce(max(xp),0) from users)"
}

if [ "$TEST" = 1 ]; then
  echo "Rehearsal: copying the live database to $DB (live data is not touched)…"
  $PSQL -d postgres -c "drop database if exists $DB" -c "create database $DB owner voya" >/dev/null
  $DC exec -T postgres sh -c "pg_dump -U voya voya | psql -q -U voya -v ON_ERROR_STOP=1 $DB" >/dev/null
else
  echo "This permanently wipes all test activity in the LIVE database (profiles are kept)."
  [ "$WIPE_ROOMS" = 1 ] && echo "Rooms will be DELETED." || echo "Rooms are kept (their activity is cleared)."
  printf 'Type RESET to continue: '
  read -r answer
  [ "$answer" = RESET ] || { echo "Cancelled."; exit 1; }
  mkdir -p /root/backups
  B="/root/backups/voya-before-reset-$(date +%F-%H%M).sql"
  $DC exec -T postgres pg_dump -U voya voya > "$B"
  [ -s "$B" ] || { echo "Backup failed ($B is empty); nothing was changed." >&2; exit 1; }
  echo "Backup: $B ($(du -h "$B" | cut -f1))"
  echo "Stopping the API so no game or chat writes during the reset…"
  $DC stop api
fi

echo "Before: $(counts "$DB")"

ROOM_SQL="UPDATE rooms SET listener_count = 0, charisma_started_at = NULL, pk = NULL, ludo = NULL, pool = NULL, video = NULL, draw = NULL, mafia = NULL, karaoke = NULL, chess = NULL, wheel = NULL, carrom = NULL, version = version + 1;
UPDATE room_seats SET occupant_user_id = NULL, stream_id = NULL, mic_muted = false, mod_muted = false, camera_off = false, updated_at = now();"
# Deleting rooms: they go in the same TRUNCATE as the tables that point at them (Postgres insists).
ROOM_TABLES=""
if [ "$WIPE_ROOMS" = 1 ]; then ROOM_SQL=""; ROOM_TABLES=", rooms, room_seats, room_admins"; fi

# One transaction: any error and nothing changes. TRUNCATE without CASCADE: if a table not listed here depends on one
# that is, Postgres refuses instead of quietly wiping it. (TRUNCATE also skips the ledgers' no-delete row triggers.)
$PSQL -d "$DB" <<SQL
BEGIN;
TRUNCATE
  chat_messages, direct_messages, dm_reads,
  gift_transactions, recharges,
  wallet_ledger, seller_ledger, diamond_ledger, cash_ledger,
  greedy_bets, greedy_rounds, rocket_bets, rocket_rounds,
  host_months, salary_lines, salary_runs, withdrawals,
  mic_sessions, live_pks, room_participants, room_kicks,
  cp_points_daily, cp_pairs, cp_proposals,
  follows, blocks, families, family_members,
  posts, post_likes, post_comments, profile_likes, profile_visits,
  user_cosmetics, user_badges, svip_grants, special_id_vouchers,
  task_claims, support_messages, support_threads, reports, event_payouts, admin_grants, otp_codes$ROOM_TABLES;

-- Levels, items worn and special IDs back to a fresh account's.
UPDATE users SET xp = 0, avatar_frame_id = NULL, card_decor_id = NULL, chat_bubble_id = NULL, entry_effect_id = NULL,
  special_id = NULL, special_id_expires_at = NULL, hide_special_id = false, pinned_badges = '{}', updated_at = now();

-- Balances to zero. ledger_total is normally only moved by ledger rows; the ledgers are empty now, so it's set to 0
-- with its guard briefly off. The commit check (balance = ledger_total) still runs: 0 = 0.
ALTER TABLE wallet_accounts DISABLE TRIGGER wallet_ledger_total_guard;
UPDATE wallet_accounts SET balance = 0, ledger_total = 0, version = version + 1;
SET CONSTRAINTS ALL IMMEDIATE; -- run the balance = ledger_total check now (0 = 0), so the guard can be switched back on
ALTER TABLE wallet_accounts ENABLE TRIGGER wallet_ledger_total_guard;
ALTER TABLE coin_sellers DISABLE TRIGGER seller_ledger_total_guard;
UPDATE coin_sellers SET balance = 0, ledger_total = 0;
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE coin_sellers ENABLE TRIGGER seller_ledger_total_guard;
UPDATE diamond_accounts SET balance = 0;
UPDATE cash_accounts SET balance_paise = 0;

$ROOM_SQL
COMMIT;
SQL

echo "After:  $(counts "$DB")"

if [ "$TEST" = 1 ]; then
  $PSQL -d postgres -c "drop database $DB" >/dev/null
  echo "Rehearsal OK: the reset ran cleanly on a copy (now deleted). Live data was not changed."
else
  echo "Starting the API…"
  $DC start api
  sleep 3
  curl -s http://127.0.0.1:3000/health && echo
  echo "Done. To undo: restore $B (see DEPLOY.md, 'Roll back')."
fi
