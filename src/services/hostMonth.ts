import { sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { agencies, agencyHosts, diamondLedger, giftCatalog, giftTransactions, hostMonths, micSessions, roomParticipants, rooms, roomSeats, walletLedger } from "../db/schema";
import { CONVERT_RUPEES_PER_DIAMOND, LIVE_MIN_SESSION_MINUTES, LIVE_VALID_DAY_MINUTES, MIC, standing } from "../lib/salaryLevels";

// ---------- mic time ----------

// Every minute: each agency host (an owner counts as a host of their own agency) on a seat in a live room (and connected) extends their session in that room, or starts
// a new one. A gap of more than ~1.5 minutes starts a new session. Muted time counts. A live agency's host on a live
// stream is only recorded while their camera is on. Sessions remember the agency.
export async function sampleMicTime() {
  const { rows } = await db.execute(sql`
    with seated as (
      select distinct s.occupant_user_id as user_id, s.room_id, h.agency_id
      from ${roomSeats} s
      join ${rooms} r on r.id = s.room_id and r.status = 'LIVE'
      join ${roomParticipants} p on p.room_id = s.room_id and p.user_id = s.occupant_user_id and p.left_at is null and p.presence = 'CONNECTED'
      join (select user_id, agency_id from ${agencyHosts} where status in ('ACTIVE', 'LEAVING')
            union select owner_id, id from ${agencies} where status <> 'CLOSED') h on h.user_id = s.occupant_user_id
      join ${agencies} a on a.id = h.agency_id
      where not (a.kind = 'LIVE' and r.kind = 'LIVE' and s.camera_off)
    ), extended as (
      update ${micSessions} m set last_at = now() from seated
      where m.user_id = seated.user_id and m.room_id = seated.room_id and m.agency_id = seated.agency_id and m.last_at > now() - interval '90 seconds'
      returning m.user_id, m.room_id
    )
    insert into ${micSessions} (user_id, room_id, agency_id, started_at, last_at)
    select user_id, room_id, agency_id, now(), now() from seated
    where not exists (select 1 from extended e where e.user_id = seated.user_id and e.room_id = seated.room_id)
    returning id`);
  return rows.length;
}

export function runMicLoop(ms = 60_000) {
  return setInterval(() => sampleMicTime().catch((e) => console.error(JSON.stringify({ level: "error", msg: "mic-sample-failed", err: String(e) }))), ms);
}

// ---------- a month's figures ----------

const IST = sql.raw(`'Asia/Kolkata'`);
// First day of the current India month, as a date ('2026-10-01').
export const currentMonth = sql<string>`date_trunc('month', now() at time zone ${IST})::date`;

// Counted mic minutes per (host, agency) in the India month starting `month` (a date): sessions of 20+ minutes, split
// at India midnight, a day under an hour counts as nothing and is capped at 2 hours. live: only time on a live stream's
// seats, sessions of 30+ minutes, no daily minimum or cap, and the days with an hour or more counted as valid days.
async function micMinutes(month: SQL, scope: SQL, live = false) {
  // Seats are sampled once a minute, so 20 minutes on a seat is recorded as 19: audio gives each session that minute back
  // (live only when checking a stay is long enough).
  const end = live ? sql`m.last_at` : sql`(m.last_at + interval '1 minute')`;
  const total = sql`sum(greatest(minutes, 0))`;
  const { rows } = await db.execute<{ user_id: string; agency_id: string; minutes: number; days: number }>(sql`
    with b as (select (${month})::timestamp at time zone ${IST} as s, ((${month})::timestamp + interval '1 month') at time zone ${IST} as e),
    pieces as (
      select m.user_id, m.agency_id, d.day,
        extract(epoch from least(${end}, (d.day + interval '1 day') at time zone ${IST}, b.e)
                         - greatest(m.started_at, d.day at time zone ${IST}, b.s)) / 60 as minutes
      from ${micSessions} m cross join b
      cross join lateral generate_series((m.started_at at time zone ${IST})::date, (${end} at time zone ${IST})::date, interval '1 day') as d(day)
      where m.last_at > b.s and m.started_at < b.e and m.agency_id is not null
        and round(extract(epoch from m.last_at + interval '1 minute' - m.started_at) / 60) >= ${live ? LIVE_MIN_SESSION_MINUTES : MIC.minSessionMinutes} and ${scope}
        and ${live ? sql`exists (select 1 from ${rooms} r where r.id = m.room_id and r.kind = 'LIVE')` : sql`true`}
    ), days as (
      select user_id, agency_id, ${live ? total : sql`case when round(${total}) >= ${MIC.minMinutesPerDay} then least(round(${total}), ${MIC.maxMinutesPerDay}) else 0 end`} as minutes from pieces group by user_id, agency_id, day
    )
    select user_id, agency_id, floor(sum(minutes))::int as minutes, count(*) filter (where minutes >= ${LIVE_VALID_DAY_MINUTES})::int as days
    from days group by user_id, agency_id`);
  return new Map(rows.map((r) => [`${r.user_id}|${r.agency_id}`, { minutes: Number(r.minutes), days: Number(r.days) }]));
}

// Every salary pool of a month (in `scope`), with its mic (or live) time and the level it reaches on its agency's sheet.
export async function poolsOf(month: SQL, scope: { pool: SQL; mic: SQL }) {
  const [pools, mic, live, kinds] = await Promise.all([
    db.execute<{ user_id: string; agency_id: string; earned: number; converted: number; settled: boolean }>(
      sql`select user_id, agency_id, earned, converted, settled_at is not null as settled from ${hostMonths} where month = ${month} and ${scope.pool}`,
    ),
    micMinutes(month, scope.mic),
    micMinutes(month, scope.mic, true),
    db.select({ id: agencies.id, kind: agencies.kind }).from(agencies),
  ]);
  const kindOf = new Map(kinds.map((a) => [a.id, a.kind]));
  const keys = new Set([...pools.rows.map((p) => `${p.user_id}|${p.agency_id}`), ...mic.keys(), ...live.keys()]);
  const byKey = new Map(pools.rows.map((p) => [`${p.user_id}|${p.agency_id}`, p]));
  return [...keys].map((k) => {
    const [userId, agencyId] = k.split("|") as [string, string];
    const p = byKey.get(k);
    const diamonds = Number(p?.earned ?? 0);
    const sheet = kindOf.get(agencyId) ?? "AUDIO";
    const t = (sheet === "LIVE" ? live : mic).get(k) ?? { minutes: 0, days: 0 };
    const validDays = sheet === "LIVE" ? t.days : 0;
    return { userId, agencyId, diamonds, converted: Number(p?.converted ?? 0), settled: !!p?.settled, micMinutes: t.minutes, validDays, ...standing(diamonds, t.minutes, sheet, validDays) };
  });
}

// This month so far, for the dashboard.
export async function monthForAgency(agencyId: string) {
  const rows = await poolsOf(currentMonth, { pool: sql`agency_id = ${agencyId}`, mic: sql`m.agency_id = ${agencyId}` });
  return new Map(rows.map((r) => [r.userId, r]));
}
// Audio hosts' India day so far (one host, or everyone in the agency): all their time on a seat, how much of it counts
// (the same rules as micMinutes), and how many more minutes, in stays long enough, before the day counts at all.
export async function micToday(agencyId: string, userId?: string) {
  const { rows } = await db.execute<{ user_id: string; mic: number; long: number }>(sql`
    with t as (select date_trunc('day', now() at time zone ${IST}) at time zone ${IST} as s, (date_trunc('day', now() at time zone ${IST}) + interval '1 day') at time zone ${IST} as e),
    stays as (
      select m.user_id, extract(epoch from least(m.last_at + interval '1 minute', t.e) - greatest(m.started_at, t.s)) / 60 as minutes,
        round(extract(epoch from m.last_at + interval '1 minute' - m.started_at) / 60) >= ${MIC.minSessionMinutes} as long
      from ${micSessions} m cross join t where m.agency_id = ${agencyId} and ${userId ? sql`m.user_id = ${userId}` : sql`true`} and m.last_at > t.s and m.started_at < t.e
    )
    select user_id, round(coalesce(sum(minutes), 0))::int as mic, round(coalesce(sum(minutes) filter (where long), 0))::int as long from stays group by user_id`);
  const byUser = new Map(rows.map((r) => [r.user_id, r]));
  return (id: string) => dayOf(byUser.get(id)?.mic ?? 0, byUser.get(id)?.long ?? 0);
}
function dayOf(mic: number, long: number) {
  const counts = long >= MIC.minMinutesPerDay;
  return { mic, counted: counts ? Math.min(long, MIC.maxMinutesPerDay) : 0, toGo: counts ? 0 : MIC.minMinutesPerDay - long, minStay: MIC.minSessionMinutes, dayMax: MIC.maxMinutesPerDay };
}
export async function monthForHost(userId: string, agencyId: string) {
  const [month, today] = await Promise.all([hostPool(userId, agencyId), micToday(agencyId, userId)]);
  return { ...month, today: month.sheet === "AUDIO" ? today(userId) : null };
}
async function hostPool(userId: string, agencyId: string) {
  const [row] = await poolsOf(currentMonth, { pool: sql`user_id = ${userId} and agency_id = ${agencyId}`, mic: sql`m.user_id = ${userId} and m.agency_id = ${agencyId}` });
  if (row) return row;
  const [a] = await db.select({ kind: agencies.kind }).from(agencies).where(sql`${agencies.id} = ${agencyId}`);
  return { userId, agencyId, diamonds: 0, converted: 0, settled: false, micMinutes: 0, validDays: 0, ...standing(0, 0, a?.kind ?? "AUDIO") };
}

// The host's "Gifts & conversions" page: where this month's pool came from, gift by gift, and what was converted.
// `since`: when they joined; the pool may hold more from an earlier stay in the same agency (shown as `other`).
export async function hostDiamonds(userId: string, agencyId: string, since: Date) {
  const from = sql`((${currentMonth})::timestamp at time zone ${IST})`;
  const [[pool], gifts, conversions] = await Promise.all([
    db
      .select({ earned: hostMonths.earned, converted: hostMonths.converted, rewards: hostMonths.rewards })
      .from(hostMonths)
      .where(sql`${hostMonths.userId} = ${userId} and ${hostMonths.agencyId} = ${agencyId} and ${hostMonths.month} = ${currentMonth}`),
    // HOST_GIFT_RECEIVED: only gifts that went to the salary pool (services/diamonds.ts).
    db.execute<{ id: string; name: string; svg: string | null; assetUrl: string; lucky: boolean; count: number; coins: number; diamonds: number }>(sql`
      select c.id, c.name, c.svg, c.asset_url as "assetUrl", c.lucky, sum(g.quantity)::float8 as count, sum(g.coins_debited)::float8 as coins, sum(l.amount)::float8 as diamonds
      from ${giftTransactions} g
      join ${diamondLedger} l on l.user_id = ${userId} and l.entry_type = 'HOST_GIFT_RECEIVED' and l.reference_id = g.id::text
      join ${giftCatalog} c on c.id = g.gift_id
      where g.recipient_id = ${userId} and g.created_at >= greatest(${from}, ${since.toISOString()}::timestamptz)
      group by c.id order by diamonds desc, c.id`),
    db.execute<{ id: number; diamonds: number; coins: number; at: string }>(sql`
      select l.id::float8 as id, (-l.amount)::float8 as diamonds, w.amount::float8 as coins, l.created_at as at
      from ${diamondLedger} l join ${walletLedger} w on w.user_id = l.user_id and w.entry_type = 'DIAMOND_CONVERT' and w.reference_id = l.id::text
      where l.user_id = ${userId} and l.entry_type = 'CONVERT_TO_COINS' and l.created_at >= ${from}
      order by l.id desc limit 100`),
  ]);
  const { earned, converted, rewards } = pool ?? { earned: 0, converted: 0, rewards: 0 };
  const other = Math.max(0, earned - rewards - gifts.rows.reduce((t, g) => t + g.diamonds, 0));
  return { earned, rewards, other, converted, deductionPaise: Math.round(converted * CONVERT_RUPEES_PER_DIAMOND * 100), gifts: gifts.rows, conversions: conversions.rows };
}
