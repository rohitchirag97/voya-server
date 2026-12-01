import { eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { cosmetics, recharges, users } from "../db/schema";
import { io } from "../io";
import { AppError, toSafeError } from "../lib/errors";

// SVIP: tier from the coins recharged (app or coin seller) between the 1st and the last day of the current calendar month
// (India time).
// It runs out when the month ends; recharging in the new month earns it again. Perk minimums: see SVIP_PERKS.
// SVIP6 is the top tier.
export const SVIP_TIERS = [
  { tier: 1, coins: 5_00_000 }, // ₹5,000 at ₹1 = 100 coins
  { tier: 2, coins: 15_00_000 },
  { tier: 3, coins: 30_00_000 },
  { tier: 4, coins: 60_00_000 },
  { tier: 5, coins: 1_20_00_000 },
  { tier: 6, coins: 2_50_00_000 },
] as const;

// Each tier's animations (entry, frame, seat badge, name decoration, profile badge) are SVGAs in
// public/games/fx/svip/<kind>/<tier>.svga; the app picks them by tier.
export const SVIP_PERKS = {
  badge: 1, // SVIP badge next to the name everywhere
  frame: 1, // the tier's own animated avatar frame (cosmetics.min_svip)
  bubble: 1, // the tier's own chat bubble
  entrance: 1, // the tier's entry banner + "SVIP1 X entered" notice, even when the room hides join notices
  seatBadge: 1, // the tier's medal plays over your seat as you take it
  gifAvatar: 3, // animated GIF profile picture (hidden again if the tier lapses)
  invisibleVisits: 4, // opening a profile doesn't add you to its Visitors
  privacy: 4, // hide your followers/following lists and your online/last seen (Settings > Privacy)
  nameDecor: 4, // an animated shimmer on your name (profile, profile card, seat)
  antiKick: 5, // room owners/admins with a lower tier can't kick, mute or unseat you
  profileBadge: 5, // an animated title badge on your profile and profile card
} as const;

export const SVIP_PERK_TEXT: { key: keyof typeof SVIP_PERKS; title: string; detail: string }[] = [
  { key: "badge", title: "SVIP badge", detail: "Your SVIP tier shows next to your name everywhere" },
  { key: "frame", title: "SVIP frames", detail: "Wear your tier's animated avatar frame (and every lower tier's)" },
  { key: "bubble", title: "SVIP chat bubbles", detail: "Chat in your tier's exclusive bubble (and every lower tier's)" },
  { key: "entrance", title: "Grand entrance", detail: "Your tier's entry banner and an announcement in every room you enter" },
  { key: "seatBadge", title: "Seat medal", detail: "Your tier's medal plays over your seat as you take it" },
  { key: "nameDecor", title: "Name shimmer", detail: "An animated shimmer on your name" },
  { key: "profileBadge", title: "Profile title badge", detail: "An animated title badge on your profile and profile card" },
  { key: "gifAvatar", title: "Animated profile picture", detail: "Use a GIF as your profile picture" },
  { key: "invisibleVisits", title: "Invisible visits", detail: "Visit profiles without showing in their Visitors" },
  { key: "privacy", title: "Privacy", detail: "Hide your followers, following and last seen from others" },
  { key: "antiKick", title: "Kick protection", detail: "Owners and admins below your tier can't kick, mute or unseat you" },
];

export const tierFor = (coins: number) => SVIP_TIERS.filter((t) => coins >= t.coins).at(-1)?.tier ?? 0;

const IST = sql.raw(`'Asia/Kolkata'`);
const monthStart = sql`(date_trunc('month', now() at time zone ${IST}) at time zone ${IST})`;
const tierValues = sql.raw(SVIP_TIERS.map((t) => `(${t.tier},${t.coins})`).join(","));
const monthCoinsSql = sql`(select coalesce(sum(r.coins), 0) from ${recharges} r where r.user_id = ${users.id} and r.status = 'SUCCESS' and r.created_at >= ${monthStart})`;

// SVIP won as a prize (svip_grants), still running: the highest such tier.
// ("users"."id" spelled out: drizzle can drop the table name, which would then mean svip_grants.id.)
const grantTierSql = sql`(select coalesce(max(g.tier), 0) from svip_grants g where g.user_id = "users"."id" and g.expires_at > now())`;

// Tier as a column, for any query that selects from users: from this month's recharges, or a prize, whichever is higher.
// shortcut: one small sum per row; cache tiers in a column if lists of users get slow.
export const svipSql = sql<number>`greatest((select coalesce(max(t.tier), 0) from (values ${tierValues}) t(tier, coins) where t.coins <= ${monthCoinsSql}), ${grantTierSql})`.mapWith(Number);

export async function svipOf(userId: string) {
  const [row] = await db.select({ svip: svipSql }).from(users).where(eq(users.id, userId));
  return row?.svip ?? 0;
}

export async function monthCoinsOf(userId: string) {
  const [row] = await db.select({ coins: sql<number>`${monthCoinsSql}`.mapWith(Number) }).from(users).where(eq(users.id, userId));
  return row?.coins ?? 0;
}

// Your SVIP page: tier, this month's progress, and when the month (and so the tier) ends.
export async function svipStatus(userId: string) {
  const [row] = await db
    .select({
      coins: sql<number>`${monthCoinsSql}`.mapWith(Number),
      monthEnd: sql<string>`((date_trunc('month', now() at time zone ${IST}) + interval '1 month') at time zone ${IST})`,
      grantTier: sql<number>`${grantTierSql}`.mapWith(Number),
      grantEnds: sql<string | null>`(select g.expires_at from svip_grants g where g.user_id = "users"."id" and g.expires_at > now() order by g.tier desc, g.expires_at desc limit 1)`,
    })
    .from(users)
    .where(eq(users.id, userId));
  const earned = tierFor(row!.coins);
  const tier = Math.max(earned, row!.grantTier);
  // A prize tier above what recharges earned lasts until the prize ends; otherwise until the month ends.
  const validUntil = tier === 0 ? null : row!.grantTier > earned && row!.grantEnds ? new Date(row!.grantEnds) : new Date(row!.monthEnd);
  const next = SVIP_TIERS.find((t) => t.tier > tier) ?? null;
  return {
    tier,
    thisMonthCoins: row!.coins,
    validUntil,
    next: next && { tier: next.tier, coins: next.coins, remaining: next.coins - row!.coins },
    tiers: SVIP_TIERS.map((t) => ({ ...t, perks: SVIP_PERK_TEXT.filter((p) => SVIP_PERKS[p.key] <= t.tier).map(({ title, detail }) => ({ title, detail })) })),
  };
}

// Kick protection: an SVIP at antiKick level or above can't be moderated by someone with a lower tier (staff excepted).
export async function assertNotSvipProtected(actorId: string, targetId: string) {
  const rows = await db.select({ id: users.id, svip: svipSql, staffRole: users.staffRole }).from(users).where(inArray(users.id, [actorId, targetId]));
  const actor = rows.find((r) => r.id === actorId);
  const target = rows.find((r) => r.id === targetId);
  if (!actor || !target || actor.staffRole) return;
  if (target.svip >= SVIP_PERKS.antiKick && target.svip > actor.svip)
    throw new AppError("SVIP_PROTECTED", 403, `SVIP${target.svip} members can't be moderated by lower tiers`);
}

// SVIP-only cosmetics: id → tier needed. Cached briefly; the catalog is small and rarely changes.
let minSvipCache: { at: number; map: Map<string, number> } | null = null;
export async function cosmeticMinSvip() {
  if (!minSvipCache || Date.now() - minSvipCache.at > 60_000) {
    const rows = await db.select({ id: cosmetics.id, minSvip: cosmetics.minSvip }).from(cosmetics);
    minSvipCache = { at: Date.now(), map: new Map(rows.map((r) => [r.id, r.minSvip])) };
  }
  return minSvipCache.map;
}
// An equipped item only shows while its owner still has the tier for it.
export const wearable = (id: string | null, svip: number, mins: Map<string, number>) => (id && (mins.get(id) ?? 0) <= svip ? id : null);

// Shown in every open room: every recharge (app or seller; their level, never the coins) and SVIP tier-ups.
// Fire-and-forget: never affects the recharge.
export type Announcement =
  | { kind: "SVIP_UP"; tier: number }
  | { kind: "RECHARGE"; level: number; leveledUp: boolean }
  | { kind: "CP_LOVE"; partnerId: string; partnerName: string }
  | { kind: "LUDO_INVITE"; roomId: string; roomTitle: string; open: number }; // a Ludo lobby looking for players (services/ludo.ts)
export function announceToAllRooms(user: { id: string; displayName: string | null; avatarUrl: string | null }, a: Announcement) {
  try {
    io.emit("app:announce", { ...a, userId: user.id, displayName: user.displayName ?? "Someone", avatarUrl: user.avatarUrl, at: new Date() });
  } catch (e) {
    toSafeError(e);
  }
}

// The user's equipped avatar frame id, only while it's enabled and they still have its SVIP tier (else null).
export const frameSql = sql<string | null>`(select c.id from ${cosmetics} c
  where c.id = ${users.avatarFrameId} and c.enabled and c.min_svip <= ${svipSql})`;

// A GIF profile picture only shows while its owner has the gifAvatar tier; otherwise it's hidden (initial shown instead).
const isGif = (url: string | null) => !!url && url.endsWith(".gif");
export const visibleAvatar = (url: string | null, svip: number) => (isGif(url) && svip < SVIP_PERKS.gifAvatar ? null : url);
export const avatarSql = sql<string | null>`(case when ${users.avatarUrl} like '%.gif' and ${svipSql} < ${SVIP_PERKS.gifAvatar} then null else ${users.avatarUrl} end)`;
