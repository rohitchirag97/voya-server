import { and, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { sign, verify } from "hono/jwt";
import { config } from "../config";
import { db, isUniqueViolation } from "../db";
import { otpCodes, userSessions, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { io, userChannel } from "../io";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";

const OTP_TTL_MS = 5 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;

const otpHash = (phone: string, code: string) => createHmac("sha256", config.jwtSecret).update(`${phone}:${code}`).digest("hex");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// OTP by SMS through apitxt.com: the only place a code is shown. Without APITXT_AUTH_KEY, local dev logs it to the
// server console and every other environment refuses.
async function sendOtp(phone: string, code: string) {
  if (!config.apitxtAuthKey) {
    if (config.env !== "development" && config.env !== "test") throw new AppError("SMS_NOT_CONFIGURED", 503);
    if (config.env === "development") console.log(JSON.stringify({ level: "info", msg: "dev-otp", phone, code }));
    return;
  }
  // mobile: country code + number, no "+" (919876543210).
  const q = new URLSearchParams({ authkey: config.apitxtAuthKey, mobile: phone.replace(/^\+/, ""), otp: code });
  const res = await fetch(`https://apitxt.com/api/sendOTP?${q}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const body = res ? await res.text().catch(() => "") : "";
  if (!res?.ok) {
    console.log(JSON.stringify({ level: "error", msg: "otp-send-failed", status: res?.status ?? 0, body: body.slice(0, 300) }));
    throw new AppError("SMS_FAILED", 502, "Couldn't send the code. Try again in a minute.");
  }
}

export async function requestOtp(phone: string) {
  rateLimit(`otp:req:${phone}`, 5, 15 * 60_000);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const row = { phone, codeHash: otpHash(phone, code), attempts: 0, expiresAt: new Date(Date.now() + OTP_TTL_MS) };
  await db.insert(otpCodes).values(row).onConflictDoUpdate({ target: otpCodes.phone, set: row });
  await sendOtp(phone, code);
  return config.env === "test" && !config.apitxtAuthKey ? { devCode: code } : {}; // only `bun test` reads it back
}

// Where a sign-in comes from: a phone (one per account) or the website (doesn't count).
export type Client = "app" | "web";

export async function verifyOtp(phone: string, code: string, client: Client = "app") {
  await checkOtp(phone, code);
  return signIn({ phone }, client);
}

export async function verifyGoogle(idToken: string, client: Client = "app") {
  return signIn(await googleId(idToken), client);
}

// Adds a second way to sign in to an existing account; each account holds at most one phone and one Google account.
export async function linkPhone(userId: string, phone: string, code: string) {
  await checkOtp(phone, code);
  return link(userId, { phone });
}

export async function linkGoogle(userId: string, idToken: string) {
  return link(userId, await googleId(idToken));
}

type Identity = { phone: string } | { googleSub: string; email: string | null };

async function link(userId: string, id: Identity) {
  const column = "phone" in id ? users.phone : users.googleSub;
  try {
    const [u] = await db.update(users).set(id).where(and(eq(users.id, userId), isNull(column))).returning();
    if (!u) throw new AppError("ALREADY_LINKED", 409, "Your account already has one linked");
    return u;
  } catch (e) {
    throw taken(e);
  }
}

const taken = (e: unknown) => (isUniqueViolation(e) ? new AppError("IDENTITY_TAKEN", 409, "That is already used by another account") : e);

// Changing the phone takes a code from both numbers. Step 1 proves the current one and returns a 15-minute pass,
// signed with its own key so it can never work as an access token.
const CHANGE_TTL_S = 15 * 60;
const changeKey = () => `${config.jwtSecret}:phone-change`;
const changeExpired = () => new AppError("CHANGE_EXPIRED", 401, "Verify your current number again");

export async function verifyCurrentPhone(user: User, code: string) {
  if (!user.phone) throw new AppError("NO_PHONE", 409, "Add a phone number first");
  await checkOtp(user.phone, code);
  return sign({ sub: user.id, phone: user.phone, exp: Math.floor(Date.now() / 1000) + CHANGE_TTL_S }, changeKey(), "HS256");
}

// Step 2: prove the new number and swap it in, only if the current number is still the one proven in step 1.
export async function changePhone(userId: string, changeToken: string, phone: string, code: string) {
  const pass = await verify(changeToken, changeKey(), "HS256").catch(() => null);
  if (!pass || pass.sub !== userId) throw changeExpired();
  if (pass.phone === phone) throw new AppError("SAME_PHONE", 400, "That is already your number");
  await checkOtp(phone, code);
  try {
    const [u] = await db.update(users).set({ phone }).where(and(eq(users.id, userId), eq(users.phone, pass.phone as string))).returning();
    if (!u) throw changeExpired();
    return u;
  } catch (e) {
    throw taken(e);
  }
}

async function checkOtp(phone: string, code: string) {
  rateLimit(`otp:verify:${phone}`, 10, 15 * 60_000);
  const [otp] = await db
    .update(otpCodes)
    .set({ attempts: sql`${otpCodes.attempts} + 1` })
    .where(and(eq(otpCodes.phone, phone), gt(otpCodes.expiresAt, new Date())))
    .returning();
  if (!otp || otp.attempts > OTP_MAX_ATTEMPTS) throw new AppError("OTP_INVALID", 401, "Code is invalid or expired");
  const ok = timingSafeEqual(Buffer.from(otp.codeHash), Buffer.from(otpHash(phone, code)));
  if (!ok) throw new AppError("OTP_INVALID", 401, "Code is invalid or expired");
  await db.delete(otpCodes).where(eq(otpCodes.phone, phone));
}

// shortcut: Google's tokeninfo endpoint checks the signature and expiry (one HTTP call per sign-in); verify against Google's JWKS locally if sign-in volume grows.
async function googleId(idToken: string) {
  if (!config.googleClientId) throw new AppError("GOOGLE_NOT_CONFIGURED", 503);
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  const t = res.ok ? ((await res.json()) as { aud?: string; iss?: string; sub?: string; email?: string; email_verified?: string }) : null;
  const ok = t?.sub && t.aud === config.googleClientId && ["accounts.google.com", "https://accounts.google.com"].includes(t.iss ?? "") && t.email_verified === "true";
  if (!ok) throw new AppError("GOOGLE_INVALID", 401, "Google sign-in failed");
  rateLimit(`google:${t.sub}`, 10, 15 * 60_000);
  return { googleSub: t.sub!, email: t.email ?? null };
}

// Finds or creates the user for a verified identity, then opens a session.
async function signIn(id: Identity, client: Client) {
  const user = await db.transaction(async (tx) => {
    const existing = () => tx.select().from(users).where("phone" in id ? eq(users.phone, id.phone) : eq(users.googleSub, id.googleSub));
    // Look up first: every insert attempt uses up a public id, even when it conflicts, so logins must not try one.
    const [known] = await existing();
    if (known) {
      if ("email" in id && id.email && id.email !== known.email) await tx.update(users).set({ email: id.email }).where(eq(users.id, known.id));
      return known;
    }
    const [created] = await tx.insert(users).values({ ...id, country: "phone" in id && id.phone.startsWith("+91") ? "IN" : null }).onConflictDoNothing().returning();
    if (!created) return (await existing())[0]!;
    // P0 test coins only; no real-money value.
    await tx.insert(walletAccounts).values({ userId: created.id, balance: config.signupBonusCoins });
    await tx.insert(walletLedger).values({
      userId: created.id,
      entryType: "PROMO_GRANT",
      amount: config.signupBonusCoins,
      referenceType: "SIGNUP_BONUS",
      referenceId: created.id,
    });
    return created;
  });
  await assertNotBanned(user);
  // Official accounts (3-4 digit official ID, src/db/setOfficialId.ts) are shared by staff: any number of phones.
  return { user, ...(await createSession(user.id, client === "app" && user.publicId > 9999 ? "app" : "web")) };
}

async function issueTokens(sessionId: string, userId: string) {
  const refreshToken = randomBytes(32).toString("base64url");
  await db
    .update(userSessions)
    .set({ refreshTokenHash: sha256(refreshToken), expiresAt: new Date(Date.now() + REFRESH_TTL_MS) })
    .where(eq(userSessions.id, sessionId));
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL_S;
  const accessToken = await sign({ sub: userId, sid: sessionId, exp }, config.jwtSecret, "HS256");
  return { accessToken, refreshToken, accessTokenExpiresAt: exp };
}

async function createSession(userId: string, client: Client) {
  const [s] = await db
    .insert(userSessions)
    .values({ userId, client, refreshTokenHash: randomBytes(32).toString("hex"), expiresAt: new Date() })
    .returning();
  if (client === "app") await signOutOtherPhones(userId, s!.id);
  return issueTokens(s!.id, userId);
}

// One phone per account: a phone sign-in ends the account's other phone sessions and drops their live connection.
// Their next request (or refresh) gets SIGNED_IN_ELSEWHERE, and the app goes back to its sign-in screen.
async function signOutOtherPhones(userId: string, keep: string) {
  const now = new Date();
  const ended = await db
    .update(userSessions)
    .set({ revokedAt: now, replacedAt: now })
    .where(and(eq(userSessions.userId, userId), eq(userSessions.client, "app"), isNull(userSessions.revokedAt), ne(userSessions.id, keep)))
    .returning({ id: userSessions.id });
  if (!ended.length) return;
  const ids = new Set(ended.map((e) => e.id));
  for (const s of await io.in(userChannel(userId)).fetchSockets()) {
    if (!ids.has(s.data.sessionId)) continue;
    s.emit("auth:replaced", {});
    s.disconnect(true);
  }
}

const elsewhere = () => new AppError("SIGNED_IN_ELSEWHERE", 401, "Your account was signed in on another phone");

export async function refresh(refreshToken: string) {
  const [s] = await db
    .select()
    .from(userSessions)
    .where(and(eq(userSessions.refreshTokenHash, sha256(refreshToken)), gt(userSessions.expiresAt, new Date())));
  if (s?.replacedAt) throw elsewhere();
  if (!s || s.revokedAt) throw new AppError("UNAUTHORIZED", 401);
  const [u] = await db.select().from(users).where(eq(users.id, s.userId));
  if (u) await assertNotBanned(u); // a banned phone learns why (and until when) here, not just "signed out"
  return issueTokens(s.id, s.userId); // rotates the refresh token
}

export async function revokeSession(sessionId: string) {
  await db.update(userSessions).set({ revokedAt: new Date() }).where(eq(userSessions.id, sessionId));
}

// Log out from all devices: every session (phones and the website) ends and every saved one-tap sign-in is cancelled.
export async function logoutEverywhere(userId: string) {
  await db.update(userSessions).set({ revokedAt: sql`coalesce(${userSessions.revokedAt}, now())`, quickTokenHash: null }).where(eq(userSessions.userId, userId));
  for (const s of await io.in(userChannel(userId)).fetchSockets()) s.disconnect(true);
}

// Logging out on a phone: the session ends, and the phone gets a token to sign back in with one tap (quickSignIn).
export const QUICK_TTL_MS = 90 * 24 * 3600_000;
export async function logoutKeepingQuickSignIn(sessionId: string) {
  const quickToken = randomBytes(32).toString("base64url");
  await db.update(userSessions).set({ revokedAt: new Date(), quickTokenHash: sha256(quickToken) }).where(eq(userSessions.id, sessionId));
  return quickToken;
}

// One tap: works once, within 90 days of the logout, on every phone that saved one (the account may be shared). Signing
// in still ends the account's other phone session (one phone at a time). Banned or deleted accounts are refused like
// any sign-in, and "log out from all devices" cancels them all. A fresh session on the same client.
export async function quickSignIn(quickToken: string) {
  const expired = () => new AppError("QUICK_SIGN_IN_EXPIRED", 401, "Please sign in again");
  // Taking the token in the same statement that checks it: two taps can't both use it.
  const [s] = await db
    .update(userSessions)
    .set({ quickTokenHash: null })
    .where(and(eq(userSessions.quickTokenHash, sha256(quickToken)), gt(userSessions.revokedAt, new Date(Date.now() - QUICK_TTL_MS))))
    .returning();
  if (!s) throw expired();
  const [user] = await db.select().from(users).where(eq(users.id, s.userId));
  if (!user) throw expired();
  await assertNotBanned(user);
  return { user, ...(await createSession(user.id, s.client as Client)) };
}

// Verifies the access JWT and that its session is still live; used by REST and Socket.IO.
export async function authenticate(token: string | undefined): Promise<{ user: User; sessionId: string }> {
  if (!token) throw new AppError("UNAUTHORIZED", 401);
  let sid: string;
  try {
    sid = (await verify(token, config.jwtSecret, "HS256")).sid as string;
  } catch {
    throw new AppError("UNAUTHORIZED", 401);
  }
  const [row] = await db
    .select({ user: users, revokedAt: userSessions.revokedAt, replacedAt: userSessions.replacedAt })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(eq(userSessions.id, sid));
  if (row?.replacedAt) throw elsewhere();
  if (!row || row.revokedAt) throw new AppError("UNAUTHORIZED", 401);
  await assertNotBanned(row.user);
  return { user: row.user, sessionId: sid };
}

// Banned: refused, with when it ends (null = lifetime) and why. A ban whose time is up lifts itself here.
export async function assertNotBanned(user: User) {
  if (user.status !== "BANNED") return;
  if (user.bannedUntil && user.bannedUntil <= new Date()) {
    await db.update(users).set({ status: "ACTIVE", bannedUntil: null, banReason: null, updatedAt: new Date() }).where(eq(users.id, user.id));
    Object.assign(user, { status: "ACTIVE", bannedUntil: null, banReason: null });
    return;
  }
  const until = user.bannedUntil?.toISOString() ?? null;
  throw new AppError("ACCOUNT_BANNED", 403, until ? `Your account is banned until ${until}` : "Your account is banned permanently", {
    until,
    reason: user.banReason,
  });
}

export async function loadUser(userId: string) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u || u.status === "BANNED") throw new AppError("UNAUTHORIZED", 401);
  return u;
}

// Gate for joining, creating, chatting, seating and gifting.
export function assertCanParticipate(user: User) {
  if (user.status !== "ACTIVE") throw new AppError("ACCOUNT_SUSPENDED", 403);
  if (!user.displayName) throw new AppError("PROFILE_INCOMPLETE", 403, "Set a display name first");
}

// A user by what people type: the 9-digit profile ID, a special ID, or the display name (unique ignoring case).
// A special ID like "RAJ" can equal someone else's name "raj"; the special ID wins.
export async function findUserByRef(ref: string) {
  const r = ref.trim();
  const special = r.toUpperCase();
  const match = or(
    eq(users.specialId, special),
    /^(\d{3,4}|\d{9})$/.test(r) ? eq(users.publicId, Number(r)) : undefined,
    /^\d+$/.test(r) ? undefined : eq(sql`lower(${users.displayName})`, r.toLowerCase()),
  );
  const [u] = await db
    .select()
    .from(users)
    .where(match)
    .orderBy(sql`(${users.specialId} = ${special}) is true desc`)
    .limit(1);
  if (!u) throw new AppError("USER_NOT_FOUND", 404, `No user ${r}`);
  return u;
}
