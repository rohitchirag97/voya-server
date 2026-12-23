import { sql } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db";
import { io } from "../io";
import { sellerCostPaise } from "./recharge";

// The admin Analytics page: headline numbers plus the last 30 India days, day by day. Deleted accounts don't count as
// users. "Active" in the daily series = joined a room that day (lastSeenAt only keeps the latest visit, so it can't
// make history); the today / 7 / 30 day totals use lastSeenAt, which also counts people who only opened the app.
// Money is what we received, in rupees: Google Play buyers' payments (GOOGLE, before Google's fee), and coin sellers'
// upfront payments for minted coins (seller_ledger MINT at the seller price). Sellers' own sales are their money.
// shortcut: mints are valued at today's seller discount; store the price on each mint if the discount ever changes.
// GOOGLE_TEST and DEV recharges are test purchases and left out.
const TZ = "Asia/Kolkata";
const DAYS = 30;

export type AnalyticsDay = { day: string; newUsers: number; activeUsers: number; googleRupees: number; sellerRupees: number };

export async function analytics() {
  // Fixed values written into the SQL: as bind parameters Postgres can't tell their types here ("at time zone $1" and
  // "date - n" both have several readings), which failed the daily query.
  const tz = sql.raw(`'${TZ}'`);
  const last = sql.raw(String(DAYS - 1));
  const perCoin = sql.raw(String(sellerCostPaise(1_000_000) / 1_000_000 / 100)); // ₹ per minted coin
  const minted = (lo: ReturnType<typeof sql>, hi?: ReturnType<typeof sql>) =>
    sql`(select coalesce(sum(amount), 0) * ${perCoin} from seller_ledger where kind = 'MINT' and created_at >= ${lo}${hi ? sql` and created_at < ${hi}` : sql``})::float8`;
  // Launch (LAUNCH_AT): free-period sign-ups and visits don't count; windows start at launch at the earliest.
  const launch = config.launchAt ? sql.raw(`'${config.launchAt.toISOString()}'::timestamptz`) : sql.raw(`'-infinity'::timestamptz`);
  const start = (n: number) => sql`greatest((date_trunc('day', now() at time zone ${tz}) - ${sql.raw(`interval '${n} days'`)}) at time zone ${tz}, ${launch})`;
  const [{ rows: [k] }, { rows: days }] = await Promise.all([
    db.execute<Record<string, number>>(sql`
      select
        (select count(*) from users where ban_reason is distinct from 'Account deleted')::int as "totalUsers",
        (select count(*) from users where created_at >= ${start(0)})::int as "newToday",
        (select count(*) from users where created_at >= ${start(6)})::int as "new7d",
        (select count(*) from users where created_at >= ${start(29)})::int as "new30d",
        (select count(*) from users where last_seen_at >= ${start(0)})::int as "activeToday",
        (select count(*) from users where last_seen_at >= ${start(6)})::int as "active7d",
        (select count(*) from users where last_seen_at >= ${start(29)})::int as "active30d",
        (select count(*) from rooms where status = 'LIVE')::int as "liveRooms",
        (select coalesce(sum(price_paise), 0) / 100.0 from recharges where provider = 'GOOGLE' and created_at >= ${start(0)})::float8 as "googleToday",
        (select coalesce(sum(price_paise), 0) / 100.0 from recharges where provider = 'GOOGLE' and created_at >= ${start(6)})::float8 as "google7d",
        (select coalesce(sum(price_paise), 0) / 100.0 from recharges where provider = 'GOOGLE' and created_at >= ${start(29)})::float8 as "google30d",
        ${minted(start(29))} as "seller30d",
        (select count(distinct user_id) from recharges where provider in ('GOOGLE', 'SELLER') and created_at >= ${start(29)})::int as "payers30d",
        (select coalesce(sum(coins_debited), 0) from gift_transactions where created_at >= ${start(29)} and not from_bag)::float8 as "giftCoins30d"`),
    db.execute<AnalyticsDay>(sql`
      with days as (select ((now() at time zone ${tz})::date - n) as d from generate_series(0, ${last}) n),
      w as (select d, greatest(d::timestamp at time zone ${tz}, ${launch}) as lo, (d + 1)::timestamp at time zone ${tz} as hi from days
        where (d + 1)::timestamp at time zone ${tz} > ${launch})
      select to_char(w.d, 'YYYY-MM-DD') as day,
        (select count(*) from users u where u.created_at >= w.lo and u.created_at < w.hi)::int as "newUsers",
        (select count(distinct p.user_id) from room_participants p where p.created_at >= w.lo and p.created_at < w.hi)::int as "activeUsers",
        (select coalesce(sum(r.price_paise), 0) / 100.0 from recharges r where r.provider = 'GOOGLE' and r.created_at >= w.lo and r.created_at < w.hi)::float8 as "googleRupees",
        ${minted(sql`w.lo`, sql`w.hi`)} as "sellerRupees"
      from w order by w.d`),
  ]);
  // Online now: phones with an open connection (each signed-in phone joins its user:<id> channel).
  const onlineNow = [...io.of("/").adapter.rooms.keys()].filter((r) => r.startsWith("user:")).length;
  return { ...k, onlineNow, days };
}
