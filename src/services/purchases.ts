import { paiseToCents } from "../lib/money";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { findUserByRef } from "./auth";

// Admin panel > Purchases: every successful coin purchase (recharges), newest first. Google Play rows carry Google's
// order number (GPA.…) so a purchase can be matched to Play Console orders and refunds. GOOGLE_TEST = a license
// tester's test-card order (no money moved); SELLER = coins a coin seller sold to the user.
const SOURCES = { google: ["GOOGLE"], test: ["GOOGLE_TEST"], seller: ["SELLER"], all: ["GOOGLE", "GOOGLE_TEST", "SELLER", "DEV"] } as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const purchasesQuery = z.object({
  source: z.enum(["google", "test", "seller", "all"]).default("google"),
  user: z.string().trim().min(1).max(60).optional(), // profile ID, Special ID or exact name
  from: day.optional(), // India dates, both days included
  to: day.optional(),
  before: z.iso.datetime().optional(), // page: rows older than this
  format: z.enum(["json", "csv"]).default("json"),
});
type Q = z.infer<typeof purchasesQuery>;
const PAGE = 100;
const CSV_MAX = 100_000;

// seller: who sold the coins (SELLER rows; null for others, and for sales whose ledger was cleared in the launch reset).
type Row = { at: string; userId: string; publicId: number; displayName: string | null; packageId: string; coins: number; rupees: number; source: string; orderId: string | null; sellerPublicId: number | null; sellerName: string | null };

async function where(q: Q) {
  const providers = SOURCES[q.source];
  const userId = q.user ? (await findUserByRef(q.user)).id : null;
  return sql.join(
    [
      sql`r.status = 'SUCCESS'`,
      sql`r.provider in (${sql.join(providers.map((p) => sql`${p}`), sql`, `)})`,
      ...(userId ? [sql`r.user_id = ${userId}`] : []),
      ...(q.from ? [sql`r.created_at >= (${q.from}::date::timestamp at time zone 'Asia/Kolkata')`] : []),
      ...(q.to ? [sql`r.created_at < ((${q.to}::date + 1)::timestamp at time zone 'Asia/Kolkata')`] : []),
    ],
    sql` and `,
  );
}

const rowsSql = (w: ReturnType<typeof sql.join>, before: string | undefined, limit: number) => sql`
  select r.created_at as at, r.user_id::text as "userId", u.public_id as "publicId", u.display_name as "displayName", r.package_id as "packageId",
    r.coins, (r.price_paise / 100.0)::float8 as rupees, r.provider as source, r.order_id as "orderId",
    su.public_id as "sellerPublicId", su.display_name as "sellerName"
  from recharges r join users u on u.id = r.user_id
  -- a coin-seller sale's idempotency key is seller:<seller_ledger id> (services/sellers.ts)
  left join seller_ledger sl on r.provider = 'SELLER' and r.idempotency_key = 'seller:' || sl.id
  left join users su on su.id = sl.seller_id
  where ${w}${before ? sql` and r.created_at < ${before}::timestamptz` : sql``}
  order by r.created_at desc limit ${limit}`;

const shape = (r: Row) => ({ ...r, at: new Date(r.at).toISOString(), publicId: Number(r.publicId), coins: Number(r.coins), rupees: Number(r.rupees), sellerPublicId: r.sellerPublicId === null ? null : Number(r.sellerPublicId) });

export async function purchases(q: Q) {
  const w = await where(q);
  const [{ rows }, { rows: [t] }] = await Promise.all([
    db.execute<Row>(rowsSql(w, q.before, PAGE)),
    db.execute<{ n: string; rupees: string; buyers: string }>(sql`select count(*) as n, coalesce(sum(r.price_paise), 0) / 100.0 as rupees, count(distinct r.user_id) as buyers from recharges r where ${w}`),
  ]);
  const out = rows.map(shape);
  return {
    rows: out,
    nextBefore: out.length === PAGE ? out.at(-1)!.at : null,
    totals: { count: Number(t!.n), rupees: Number(t!.rupees), buyers: Number(t!.buyers) },
  };
}

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s; // a name can't run as a spreadsheet formula
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};
// shortcut: up to CSV_MAX rows in one file, newest first; narrow the dates for more.
export async function purchasesCsv(q: Q) {
  const { rows } = await db.execute<Row>(rowsSql(await where(q), undefined, CSV_MAX));
  const head = "time_utc,user_id,public_id,name,package,coins,usd,source,order_id,seller_public_id,seller_name";
  return [head, ...rows.map(shape).map((r) => [r.at, r.userId, r.publicId, r.displayName, r.packageId, r.coins, (paiseToCents(r.rupees * 100) / 100).toFixed(2), r.source, r.orderId, r.sellerPublicId, r.sellerName].map(cell).join(","))].join("\n");
}
