import { and, count, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, type Tx } from "../db";
import { appSettings, referrals, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { config } from "../config";
import { findUserByRef } from "./auth";
import { userSummary } from "./rooms";

// Referral rewards, set in the admin panel (Referrals). The new user gets inviteeCoins when they finish their profile
// with an invite code; the inviter gets inviterCoins for each counted referral.
export const referralSettings = z.object({
  enabled: z.boolean(),
  inviteeCoins: z.number().int().min(0).max(10_000_000),
  inviterCoins: z.number().int().min(0).max(10_000_000),
});
export type ReferralSettings = z.infer<typeof referralSettings>;
const DEFAULTS: ReferralSettings = { enabled: true, inviteeCoins: 13_000, inviterCoins: 0 };

export async function getSettings(q: Tx | typeof db = db): Promise<ReferralSettings> {
  const [row] = await q.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, "referral"));
  return { ...DEFAULTS, ...(row?.value as Partial<ReferralSettings> | undefined) };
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

const credit = async (tx: Tx, userId: string, coins: number, entryType: string, ref: string) => {
  if (coins <= 0) return;
  await tx.insert(walletAccounts).values({ userId, balance: 0 }).onConflictDoNothing();
  await tx
    .update(walletAccounts)
    .set({ balance: sql`${walletAccounts.balance} + ${coins}`, version: sql`${walletAccounts.version} + 1` })
    .where(eq(walletAccounts.userId, userId));
  await tx.insert(walletLedger).values({ userId, entryType, amount: coins, referenceType: "REFERRAL", referenceId: ref });
};

// Find the inviter for a code (public ID or Special ID), before the profile is saved, so a wrong code can be fixed.
export async function inviterFor(invitee: User, code: string) {
  const s = await getSettings();
  if (!s.enabled) throw new AppError("REFERRALS_OFF", 409, "Invite codes aren't being accepted right now");
  const [done] = await db.select({ id: referrals.inviteeId }).from(referrals).where(eq(referrals.inviteeId, invitee.id));
  if (done) throw new AppError("ALREADY_REFERRED", 409, "You already used an invite code");
  const inviter = await findUserByRef(code).catch(() => null);
  if (!inviter || inviter.status !== "ACTIVE" || !/^[A-Za-z0-9]+$/.test(code.trim())) throw new AppError("INVITE_CODE_NOT_FOUND", 400, "That invite code doesn't exist. Check it, or leave it empty.");
  if (inviter.id === invitee.id) throw new AppError("INVITE_CODE_SELF", 400, "You can't use your own invite code");
  return inviter;
}

// The new user finished their profile with an invite code: pay them, and the inviter if the referral counts.
// Locked per phone so two accounts finishing at once on the same phone can't both count.
export async function claim(tx: Tx, invitee: User, inviter: User, rawDevice: string | undefined) {
  const s = await getSettings(tx);
  const deviceId = cleanDeviceId(rawDevice);
  if (deviceId) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"referral:" + deviceId}))`);
  let reason: string | null = null;
  if (!deviceId) reason = "NO_DEVICE";
  else if (inviter.deviceId === deviceId) reason = "INVITER_DEVICE";
  else {
    const [used] = await tx.select({ id: referrals.inviteeId }).from(referrals).where(and(eq(referrals.deviceId, deviceId), eq(referrals.counted, true))).limit(1);
    if (used) reason = "SAME_DEVICE";
  }
  const counted = reason === null;
  const inviterCoins = counted ? s.inviterCoins : 0;
  const inserted = await tx
    .insert(referrals)
    .values({ inviteeId: invitee.id, inviterId: inviter.id, deviceId, counted, reason, inviteeCoins: s.inviteeCoins, inviterCoins })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) return null; // a retry: already paid
  await credit(tx, invitee.id, s.inviteeCoins, "REFERRAL_BONUS", inviter.id);
  await credit(tx, inviter.id, inviterCoins, "REFERRAL_REWARD", invitee.id);
  return { counted, inviteeCoins: s.inviteeCoins };
}

// My invite page: my code, what each side gets, and the friends who joined with it.
export async function mine(user: User) {
  const s = await getSettings();
  const code = user.specialId ?? String(user.publicId);
  const [[t], friends] = await Promise.all([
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
  const link = config.appStoreUrl || `${config.publicUrl}/download`;
  return {
    enabled: s.enabled,
    code,
    inviteeCoins: s.inviteeCoins,
    inviterCoins: s.inviterCoins,
    joined: t?.joined ?? 0,
    counted: t?.counted ?? 0,
    earned: Number(t?.earned ?? 0),
    shareText: `Join me on VoyaLive, live voice rooms and fun with friends! Use my invite code ${code} when you set up your profile and get ${s.inviteeCoins.toLocaleString("en-IN")} coins free. ${link}`,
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
