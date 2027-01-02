import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import { cosmetics, recharges, users } from "../db/schema";
import { io } from "../io";
import { AppError, toSafeError } from "../lib/errors";

// SVIP: tier from the coins recharged (app or coin seller) in a calendar month (India time), kept until the end of the
// next month. Perk minimums: see SVIP_PERKS.
// Nine tiers, ₹2,000 to ₹3,50,000 at an even ratio (re-spread 2026-12-23, was ₹3,000 to ₹5,00,000); lowering them can only lift members a tier.
export const SVIP_TIERS = [
  { tier: 1, coins: 2_00_000 }, // ₹2,000 at ₹1 = 100 coins; each tier about ×1.9 the last
  { tier: 2, coins: 4_00_000 }, // ₹4,000
  { tier: 3, coins: 7_50_000 }, // ₹7,500
  { tier: 4, coins: 14_00_000 }, // ₹14,000
  { tier: 5, coins: 26_00_000 }, // ₹26,000
  { tier: 6, coins: 50_00_000 }, // ₹50,000
  { tier: 7, coins: 95_00_000 }, // ₹95,000
  { tier: 8, coins: 1_85_00_000 }, // ₹1,85,000
  { tier: 9, coins: 3_50_00_000 }, // ₹3,50,000
] as const;
export const TOP_TIER = SVIP_TIERS.at(-1)!.tier;

// Each tier's designs (entry banner, full-screen entrance, seat medal, speaking waves, name pill, ...) are listed in
// svip_assets (admin panel > SVIP); the built-in ones are in public/games/fx/svip/v2/<kind>/<tier>.<ext>.
export const SVIP_PERKS = {
  badge: 1, // SVIP badge next to the name everywhere
  frame: 1, // the tier's own animated avatar frame (cosmetics.min_svip)
  bubble: 1, // the tier's own chat bubble
  entrance: 1, // the tier's entry banner + "SVIP1 X entered" notice, even when the room hides join notices
  seatBadge: 1, // the tier's medal plays over your seat as you take it
  gifAvatar: 2, // animated GIF profile picture (hidden again if the tier lapses)
  specialId: 3, // a free 30-day Special ID, once for each month the recharges reach this tier
  hideLastSeen: 1, // hide your online/last seen (Settings > Privacy)
  hideFollows: 2, // hide your followers/following lists (Settings > Privacy)
  hideRank: 2, // "Hidden user" to others on leaderboards (Settings > Privacy)
  invisibleVisits: 4, // opening a profile doesn't add you to its Visitors
  dmFriendsOnly: 4, // only friends (mutual follows) can message you (Settings > Privacy)
  nameDecor: 4, // an animated shimmer on your name (profile, profile card, seat)
  antiKick: 5, // no room owner or admin (whatever their tier) can kick, mute or unseat you; VoyaLive staff still can
  profileBadge: 5, // an animated title badge on your profile and profile card
  hideIdentity: 9, // others see a "Mystery User": no name, picture, level, badges, charisma; profile closed (Settings > Privacy)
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
  { key: "specialId", title: "Free Special ID", detail: "Pick your own ID for 30 days, every month you recharge to this tier" },
  { key: "hideRank", title: "Hidden on leaderboards", detail: "Others see your rank, but not your name or picture" },
  { key: "invisibleVisits", title: "Invisible visits", detail: "Visit profiles without showing in their Visitors" },
  { key: "hideLastSeen", title: "Hidden last seen", detail: "Others don't see when you're online or were last around" },
  { key: "hideFollows", title: "Private follow lists", detail: "Others can't open your followers and following" },
  { key: "dmFriendsOnly", title: "Friends-only messages", detail: "Only friends (you follow each other) can message you" },
  { key: "antiKick", title: "Kick protection", detail: "No room owner or admin can kick, mute or unseat you" },
  { key: "hideIdentity", title: "Hide my identity", detail: "Show as a Mystery User: no name, picture, level, badges or charisma, and your profile stays closed" },
];

export const tierFor = (coins: number) => SVIP_TIERS.filter((t) => coins >= t.coins).at(-1)?.tier ?? 0;

const IST = sql.raw(`'Asia/Kolkata'`);
const monthStart = sql`(date_trunc('month', now() at time zone ${IST}) at time zone ${IST})`;
const tierValues = sql.raw(SVIP_TIERS.map((t) => `(${t.tier},${t.coins})`).join(","));
const lastMonthStart = sql`((date_trunc('month', now() at time zone ${IST}) - interval '1 month') at time zone ${IST})`;
const monthCoinsSql = sql`(select coalesce(sum(r.coins), 0) from ${recharges} r where r.user_id = ${users.id} and r.status = 'SUCCESS' and r.created_at >= ${monthStart})`;
const lastCoinsSql = sql`(select coalesce(sum(r.coins), 0) from ${recharges} r where r.user_id = ${users.id} and r.status = 'SUCCESS' and r.created_at >= ${lastMonthStart} and r.created_at < ${monthStart})`;

// SVIP won as a prize (svip_grants), still running: the highest such tier.
// ("users"."id" spelled out: drizzle can drop the table name, which would then mean svip_grants.id.)
const grantTierSql = sql`(select coalesce(max(g.tier), 0) from svip_grants g where g.user_id = "users"."id" and g.expires_at > now())`;

// Tier as a column, for any query that selects from users: from this month's or last month's recharges, or a prize, whichever is higher.
// shortcut: two small sums per row; cache tiers in a column if lists of users get slow.
export const svipSql = sql<number>`greatest((select coalesce(max(t.tier), 0) from (values ${tierValues}) t(tier, coins) where t.coins <= greatest(${monthCoinsSql}, ${lastCoinsSql})), ${grantTierSql})`.mapWith(Number);

export async function svipOf(userId: string) {
  const [row] = await db.select({ svip: svipSql }).from(users).where(eq(users.id, userId));
  return row?.svip ?? 0;
}

// Coins recharged this month and last month.
export async function monthCoinsOf(userId: string) {
  const [row] = await db
    .select({ month: sql<number>`${monthCoinsSql}`.mapWith(Number), last: sql<number>`${lastCoinsSql}`.mapWith(Number) })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? { month: 0, last: 0 };
}

// Your SVIP page: tier, this month's progress, when the tier ends, and what keeps it.
export async function svipStatus(userId: string) {
  const [row] = await db
    .select({
      coins: sql<number>`${monthCoinsSql}`.mapWith(Number),
      lastCoins: sql<number>`${lastCoinsSql}`.mapWith(Number),
      nextMonthEnd: sql<string>`((date_trunc('month', now() at time zone ${IST}) + interval '2 months') at time zone ${IST})`,
      monthEnd: sql<string>`((date_trunc('month', now() at time zone ${IST}) + interval '1 month') at time zone ${IST})`,
      grantTier: sql<number>`${grantTierSql}`.mapWith(Number),
      grantEnds: sql<string | null>`(select g.expires_at from svip_grants g where g.user_id = "users"."id" and g.expires_at > now() order by g.tier desc, g.expires_at desc limit 1)`,
    })
    .from(users)
    .where(eq(users.id, userId));
  const earned = tierFor(row!.coins);
  const kept = tierFor(row!.lastCoins);
  const tier = Math.max(earned, kept, row!.grantTier);
  // Earned this month: lasts through next month. Earned last month: through this one. A prize: until the prize ends.
  const validUntil = tier === 0 ? null : new Date(earned === tier ? row!.nextMonthEnd : kept === tier ? row!.monthEnd : row!.grantEnds!);
  const keepCoins = SVIP_TIERS.find((t) => t.tier === kept)?.coins ?? 0;
  const next = SVIP_TIERS.find((t) => t.tier > tier) ?? null;
  return {
    tier,
    thisMonthCoins: row!.coins,
    validUntil,
    next: next && { tier: next.tier, coins: next.coins, remaining: next.coins - row!.coins },
    // On last month's tier: what this month still needs for it to carry on.
    keep: kept === tier && kept > earned ? { tier: kept, remaining: keepCoins - row!.coins } : null,
    perks: SVIP_PERK_TEXT.map(({ key, title, detail }) => ({ key, title, detail, tier: SVIP_PERKS[key] })).sort((a, b) => a.tier - b.tier),
    tiers: SVIP_TIERS.map((t) => ({ ...t, perks: SVIP_PERK_TEXT.filter((p) => SVIP_PERKS[p.key] <= t.tier).map(({ title, detail }) => ({ title, detail })) })),
  };
}

// Kick protection: an SVIP at antiKick level or above can't be kicked, muted or unseated by any room owner or admin,
// whatever their tier. VoyaLive staff still can (they handle abuse reports).
export async function assertNotSvipProtected(actorId: string, targetId: string) {
  const rows = await db.select({ id: users.id, svip: svipSql, staffRole: users.staffRole }).from(users).where(inArray(users.id, [actorId, targetId]));
  const actor = rows.find((r) => r.id === actorId);
  const target = rows.find((r) => r.id === targetId);
  if (!actor || !target || actor.staffRole) return;
  if (target.svip >= SVIP_PERKS.antiKick) throw new AppError("SVIP_PROTECTED", 403, `SVIP${target.svip} members have kick protection`);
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
  | { kind: "LUDO_INVITE"; roomId: string; roomTitle: string; open: number } // a Ludo lobby looking for players (services/ludo.ts)
  | { kind: "LUCKY_POCKET"; roomId: string; roomTitle: string; coins: number } // every lucky pocket, any size (services/luckyPocket.ts)
  // A gift send worth BIG_GIFT_COINS or more (services/gifts.ts). `to` keeps userId so Mystery Users stay masked.
  | { kind: "BIG_GIFT"; roomId: string; roomTitle: string; gift: { id: string; name: string; svg: string | null; assetUrl: string }; quantity: number; to: { userId: string | null; displayName: string } };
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

// Hide my identity: who is hidden right now (the setting on and the tier still held) -> their real name, for
// lib/mystery.ts. Refreshed every minute (tiers lapse) and at once when someone changes the setting.
// shortcut: per server process; fine while the API runs on one node.
export const hiddenIdentities = new Map<string, string>();
export async function refreshHiddenIdentities() {
  const rows = await db
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .where(and(eq(users.hideIdentity, true), sql`${svipSql} >= ${SVIP_PERKS.hideIdentity}`));
  hiddenIdentities.clear();
  for (const r of rows) hiddenIdentities.set(r.id, r.name ?? "");
}
export const isHiddenIdentity = (userId: string) => hiddenIdentities.has(userId);
export async function runHiddenIdentities() {
  await refreshHiddenIdentities();
  setInterval(() => refreshHiddenIdentities().catch(toSafeError), 60_000);
}

// Leaderboard rows as `viewerId` sees them: people who hide their rank keep the place and score, nothing that names them.
export async function maskHidden<T extends { userId: string }>(rows: T[], viewerId: string): Promise<T[]> {
  const ids = rows.map((r) => r.userId).filter((id) => id !== viewerId);
  if (!ids.length) return rows;
  const hidden = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, ids), eq(users.hideRank, true), sql`${svipSql} >= ${SVIP_PERKS.hideRank}`));
  const set = new Set(hidden.map((h) => h.id));
  const blank = { displayName: "Hidden user", avatarUrl: null, gender: null, level: 0, staffRole: null, vTag: null, svip: 0, frameId: null };
  return rows.map((r, i) => {
    if (!set.has(r.userId)) return r;
    const shown = Object.fromEntries(Object.entries(blank).filter(([k]) => k in r));
    return { ...r, ...shown, userId: `hidden-${i}` };
  });
}
