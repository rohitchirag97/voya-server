import { and, asc, count, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db, isUniqueViolation, type Tx } from "../db";
import { appSettings, events, joinBonuses, referrals, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { config } from "../config";
import { userSummary } from "./rooms";

// Referral rewards, set in the admin panel (Referrals). The new user gets inviteeCoins when they finish their profile
// with an invite code; the inviter gets inviterCoins for each counted referral. Someone who joins without a code gets
// joinCoins instead (one per phone, and not on a phone that already got an invite reward).
export const referralSettings = z.object({
  enabled: z.boolean(),
  inviteeCoins: z.number().int().min(0).max(10_000_000),
  inviterCoins: z.number().int().min(0).max(10_000_000),
  joinCoins: z.number().int().min(0).max(10_000_000).default(13_000),
});
export type ReferralSettings = z.infer<typeof referralSettings>;
const DEFAULTS: ReferralSettings = { enabled: true, inviteeCoins: 13_000, inviterCoins: 5_000, joinCoins: 13_000 };

// Free coins stop when 1 Jan 2027 starts in India (owner, 2026-12-30). Codes still work and count in events. Rewards
// saved in the panel after that moment apply again.
export const REWARDS_END = new Date("2027-01-01T00:00:00+05:30");
export function settingsAt(saved: { value: unknown; updatedAt: Date } | undefined, now: Date): ReferralSettings {
  const s = { ...DEFAULTS, ...(saved?.value as Partial<ReferralSettings> | undefined) };
  const ended = now >= REWARDS_END && !(saved && saved.updatedAt >= REWARDS_END);
  return ended ? { ...s, inviteeCoins: 0, inviterCoins: 0, joinCoins: 0 } : s;
}

export async function getSettings(q: Tx | typeof db = db): Promise<ReferralSettings> {
  const [row] = await q.select({ value: appSettings.value, updatedAt: appSettings.updatedAt }).from(appSettings).where(eq(appSettings.key, "referral"));
  return settingsAt(row, new Date());
}

export async function saveSettings(staff: User, value: ReferralSettings) {
  await db
    .insert(appSettings)
    .values({ key: "referral", value, updatedBy: staff.id })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedBy: staff.id, updatedAt: new Date() } });
  return value;
}

// An Android ID as the app sends it (X-Device-Id); anything else counts as no device.
export const cleanDeviceId = (raw: string | undefined) => (raw && /^[A-Za-z0-9._:-]{4,128}$/.test(raw) ? raw : null);
// The app marks its phone ID "clone.…" when it runs in a cloned or dual app (another account on the same phone).
const isClone = (raw: string | undefined) => !!raw?.startsWith("clone.");
const CLONE = () => new AppError("INVITE_CLONE_APP", 400, "Invite rewards don't work in a cloned or dual app. Use the original app, or leave the code empty.");

const credit = async (tx: Tx, userId: string, coins: number, entryType: string, ref: string) => {
  if (coins <= 0) return;
  await tx.insert(walletAccounts).values({ userId, balance: 0 }).onConflictDoNothing();
  await tx
    .update(walletAccounts)
    .set({ balance: sql`${walletAccounts.balance} + ${coins}`, version: sql`${walletAccounts.version} + 1` })
    .where(eq(walletAccounts.userId, userId));
  await tx.insert(walletLedger).values({ userId, entryType, amount: coins, referenceType: "REFERRAL", referenceId: ref });
};

// Invite codes: 6 random characters, without look-alikes (0/O, 1/I) so they're easy to read out and type.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => ALPHABET[b % ALPHABET.length]).join("");

// My code, made on first use (a clash with someone else's just tries another).
export async function codeFor(user: User) {
  if (user.inviteCode) return user.inviteCode;
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const made = await db
      .update(users)
      .set({ inviteCode: code })
      .where(and(eq(users.id, user.id), isNull(users.inviteCode)))
      .returning({ code: users.inviteCode })
      .catch((e) => {
        if (isUniqueViolation(e)) return [];
        throw e;
      });
    if (made[0]?.code) return made[0].code;
    const [again] = await db.select({ code: users.inviteCode }).from(users).where(eq(users.id, user.id));
    if (again?.code) return again.code; // made by a request at the same moment
  }
  throw new AppError("INVITE_CODE_BUSY", 503, "Couldn't make your invite code, try again");
}

// One reward per phone: only the first account on a phone that uses an invite code gets the coins and counts for
// the inviter (and in event rankings). Anything else is refused with the reason, before the profile is saved.
async function phoneProblem(q: Tx | typeof db, inviter: User, deviceId: string | null) {
  if (!deviceId) return new AppError("INVITE_NO_DEVICE", 400, "Update the app to use an invite code");
  if (inviter.deviceId === deviceId) return new AppError("INVITE_OWN_PHONE", 400, "An invite code can't be used on the inviter's own phone. Leave it empty to continue.");
  if (await phoneRewarded(q, deviceId)) return new AppError("INVITE_PHONE_USED", 400, "This phone already got a joining reward. Leave the code empty to continue.");
  return null;
}

// Did any account on this phone already get an invite reward or the joining bonus?
async function phoneRewarded(q: Tx | typeof db, deviceId: string) {
  const [ref] = await q.select({ id: referrals.inviteeId }).from(referrals).where(eq(referrals.deviceId, deviceId)).limit(1);
  if (ref) return true;
  const [join] = await q.select({ id: joinBonuses.userId }).from(joinBonuses).where(eq(joinBonuses.deviceId, deviceId)).limit(1);
  return !!join;
}

// Finished the profile without an invite code: the joining bonus, once per phone. No phone ID (a very old app) gets
// nothing, since there's no way to stop extra accounts.
export async function claimJoinBonus(tx: Tx, user: User, rawDevice: string | undefined) {
  const s = await getSettings(tx);
  const deviceId = cleanDeviceId(rawDevice);
  if (!deviceId || isClone(deviceId) || s.joinCoins <= 0) return null;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"referral:" + deviceId}))`);
  if (await phoneRewarded(tx, deviceId)) return null;
  const inserted = await tx.insert(joinBonuses).values({ userId: user.id, deviceId, coins: s.joinCoins }).onConflictDoNothing().returning();
  if (!inserted.length) return null; // this account already got it
  await credit(tx, user.id, s.joinCoins, "JOIN_BONUS", "join");
  return { joinCoins: s.joinCoins };
}

// Find the inviter for a code and check the phone, before the profile is saved, so the person can fix it or leave
// the code empty.
export async function inviterFor(invitee: User, code: string, rawDevice: string | undefined) {
  const s = await getSettings();
  if (!s.enabled) throw new AppError("REFERRALS_OFF", 409, "Invite codes aren't being accepted right now");
  const [done] = await db.select({ id: referrals.inviteeId }).from(referrals).where(eq(referrals.inviteeId, invitee.id));
  if (done) throw new AppError("ALREADY_REFERRED", 409, "You already used an invite code");
  const c = code.trim().toUpperCase();
  const [inviter] = /^[A-Z0-9]{6}$/.test(c) ? await db.select().from(users).where(eq(users.inviteCode, c)) : [];
  if (!inviter || inviter.status !== "ACTIVE") throw new AppError("INVITE_CODE_NOT_FOUND", 400, "That invite code doesn't exist. Check it, or leave it empty.");
  if (inviter.id === invitee.id) throw new AppError("INVITE_CODE_SELF", 400, "You can't use your own invite code");
  if (isClone(rawDevice)) throw CLONE();
  const problem = await phoneProblem(db, inviter, cleanDeviceId(rawDevice));
  if (problem) throw problem;
  return inviter;
}

// The new user finished their profile with an invite code: pay both. Locked per phone and checked again, so two
// accounts finishing at the same moment on one phone can't both be paid (the second one's save is refused).
export async function claim(tx: Tx, invitee: User, inviter: User, rawDevice: string | undefined) {
  const s = await getSettings(tx);
  if (isClone(rawDevice)) throw CLONE();
  const deviceId = cleanDeviceId(rawDevice);
  if (deviceId) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"referral:" + deviceId}))`);
  const problem = await phoneProblem(tx, inviter, deviceId);
  if (problem) throw problem;
  const inserted = await tx
    .insert(referrals)
    .values({ inviteeId: invitee.id, inviterId: inviter.id, deviceId, counted: true, reason: null, inviteeCoins: s.inviteeCoins, inviterCoins: s.inviterCoins })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) return null; // a retry: already paid
  await credit(tx, invitee.id, s.inviteeCoins, "REFERRAL_BONUS", inviter.id);
  await credit(tx, inviter.id, s.inviterCoins, "REFERRAL_REWARD", invitee.id);
  return { inviteeCoins: s.inviteeCoins };
}

// My invite page: my code, what each side gets, and the friends who joined with it.
// The invite message. *bold* and _italic_ are WhatsApp formatting (shown as plain text elsewhere, still reads fine).
function shareText(name: string | null, code: string, coins: number, event: { title: string } | null, link: string) {
  return [
    `🎉 *${name ? `${name} invited you` : "You're invited"} to VoyaLive!*`,
    "",
    "Live voice rooms, games and new friends, all in one app.",
    "",
    ...(coins > 0 ? [`🎁 *Get ${coins.toLocaleString("en-IN")} free coins* when you join with my invite.`, ""] : event ? [`🎁 *${event.title}* is on now. See the rewards on the event page in the app.`, ""] : ["🎁 A new invite event is coming soon, with rewards to win.", ""]),
    `👉 Install here: ${link}`,
    "",
    `🔑 Invite code: *${code}*`,
    "_Added automatically when you install from the link above._",
  ].join("\n");
}

// The live event that ranks or rewards inviting friends, if there is one.
async function inviteEvent() {
  const [e] = await db
    .select({ id: events.id, title: events.title })
    .from(events)
    .where(and(eq(events.published, true), lte(events.startsAt, sql`now()`), gt(events.endsAt, sql`now()`), sql`jsonb_path_exists(${events.config}, '$.**.metric ? (@ == "REFERRALS")')`))
    .orderBy(asc(events.sortOrder), desc(events.startsAt))
    .limit(1);
  return e ?? null;
}

export async function mine(user: User) {
  const s = await getSettings();
  const code = await codeFor(user);
  const [event, [t], friends] = await Promise.all([
    inviteEvent(),
    db
      .select({ joined: count(), counted: sql<number>`count(*) filter (where ${referrals.counted})::int`, earned: sql<number>`coalesce(sum(${referrals.inviterCoins}), 0)::float8` })
      .from(referrals)
      .where(eq(referrals.inviterId, user.id)),
    db
      .select({ ...userSummary, counted: referrals.counted, joinedAt: referrals.createdAt })
      .from(referrals)
      .innerJoin(users, eq(users.id, referrals.inviteeId))
      .where(eq(referrals.inviterId, user.id))
      .orderBy(desc(referrals.createdAt))
      .limit(100),
  ]);
  // Google Play hands `referrer` to the app on its first launch (Install Referrer), which fills in the code by itself.
  // Always the Play Store (never the website APK): only Play passes the code on. APP_STORE_URL is used only if it's a Play link.
  const store = /play\.google\.com/.test(config.appStoreUrl) ? config.appStoreUrl : "https://play.google.com/store/apps/details?id=com.voyalive";
  const link = `${store}${store.includes("?") ? "&" : "?"}referrer=${encodeURIComponent(`invite=${code}`)}`;
  return {
    enabled: s.enabled,
    event, // null: the app says a new one is coming
    code,
    inviteeCoins: s.inviteeCoins,
    inviterCoins: s.inviterCoins,
    joined: t?.joined ?? 0,
    counted: t?.counted ?? 0,
    earned: Number(t?.earned ?? 0),
    shareText: shareText(user.displayName, code, s.inviteeCoins, event, link),
    friends,
  };
}

// Admin panel: totals and the latest referrals, with why a referral didn't count.
export async function adminList() {
  const inviter = sql`(select json_build_object('userId', u.id, 'displayName', u.display_name, 'publicId', u.public_id) from users u where u.id = ${referrals.inviterId})`;
  const invitee = sql`(select json_build_object('userId', u.id, 'displayName', u.display_name, 'publicId', u.public_id) from users u where u.id = ${referrals.inviteeId})`;
  const [[totals], rows, settings] = await Promise.all([
    db
      .select({
        joined: count(),
        counted: sql<number>`count(*) filter (where ${referrals.counted})::int`,
        inviteeCoins: sql<number>`coalesce(sum(${referrals.inviteeCoins}), 0)::float8`,
        inviterCoins: sql<number>`coalesce(sum(${referrals.inviterCoins}), 0)::float8`,
      })
      .from(referrals),
    db
      .select({ inviter, invitee, counted: referrals.counted, reason: referrals.reason, deviceId: referrals.deviceId, inviteeCoins: referrals.inviteeCoins, inviterCoins: referrals.inviterCoins, createdAt: referrals.createdAt })
      .from(referrals)
      .orderBy(desc(referrals.createdAt))
      .limit(200),
    getSettings(),
  ]);
  return { settings, totals, rows };
}
