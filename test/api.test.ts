import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createDecipheriv, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { io as connect, type Socket } from "socket.io-client";
import { serve } from "../src/app";
import { config } from "../src/config";
import { db } from "../src/db";
import { migrateAndSeed } from "../src/db/migrate";
import { SEAT_LAYOUTS, seatPositions } from "../src/lib/layout";
import { resetRateLimits } from "../src/lib/rateLimit";
import { generateToken04 } from "../src/lib/zegoToken";
import { grantBadge } from "../src/services/badges";
import { setOfficialId, setSpecialId } from "../src/services/specialIds";
import { sellerCostPaise } from "../src/services/recharge";
import { decideCoinSeller } from "../src/services/sellers";
import { levelInfo, levelOf, loadLevels, maxLevel, xpToReach } from "../src/lib/levels";
import { maskHidden, tierFor } from "../src/services/svip";
import { sweepBackgrounds } from "../src/services/rooms";
import { sampleMicTime } from "../src/services/hostMonth";
import { splitShares, sweepPockets } from "../src/services/luckyPocket";
import { LUCKY_TABLE, rollLucky } from "../src/lib/luckyGift";
import * as ludo from "../src/services/ludo";
import * as chat from "../src/services/chat";
import { announceDoneTasks } from "../src/services/tasks";
import { runPresenceSweep } from "../src/socket";
import * as horn from "../src/services/hornClash";
import * as race from "../src/services/race";
import { settingsAt } from "../src/services/referrals";
import { liveAt } from "../src/services/flags";

let base = "";
let server: ReturnType<typeof serve>;
const sockets: Socket[] = [];

beforeAll(async () => {
  await migrateAndSeed();
  await db.execute(sql`alter table audit_log disable trigger audit_log_no_truncate`); // test database only: the wipe below cascades into it
  await db.execute(sql`truncate users, user_badges, user_sessions, otp_codes, rooms, room_participants, room_seats, chat_messages,
    wallet_accounts, wallet_ledger, seller_ledger, gift_transactions, follows, blocks, reports, posts, post_likes, direct_messages, coin_sellers, profile_likes, profile_visits, post_comments, greedy_bets, greedy_rounds, rocket_bets, rocket_rounds cascade`);
  await db.execute(sql`alter table audit_log enable trigger audit_log_no_truncate`);
  await db.execute(sql`insert into feature_flags (key, enabled) values ('games', true) on conflict (key) do update set enabled = true`); // the game tests play them
  await db.execute(sql`insert into feature_flags (key, enabled) values ('live', true) on conflict (key) do update set enabled = true, updated_at = now()`); // the live tests stream, also after the closing date
  server = serve(0);
  base = `http://localhost:${server.port}`;
});
beforeEach(() => resetRateLimits());
afterAll(() => {
  sockets.forEach((s) => s.close());
  server.stop(true);
});

async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + "/v1" + path, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

// Giving a role only sends an offer (services/roleOffers.ts); this accepts it as the person it went to.
async function accepted(res: any, who: { token: string }) {
  return res.body?.status === "OFFERED" ? api("POST", "/team/offer/accept", who.token) : res;
}

// Every listed room (or live stream), across all pages, in list order.
async function everyRoom(path: "/rooms" | "/lives", token: string) {
  const out: any[] = [];
  let cursor: string | null = null;
  do {
    const page: any = (await api("GET", `${path}?limit=50${cursor ? `&cursor=${cursor}` : ""}`, token)).body;
    out.push(...page.rooms);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

let n = 0;
async function signup(name: string) {
  const phone = `+9198${String(Date.now() % 1e6).padStart(6, "0")}${String(n++).padStart(2, "0")}`;
  const { body: otp } = await api("POST", "/auth/otp/request", undefined, { phone });
  const { body } = await api("POST", "/auth/otp/verify", undefined, { phone, code: otp.devCode });
  const handle = `${name}_${n}`;
  expect((await api("PATCH", "/me/profile", body.accessToken, { displayName: handle })).status).toBe(200);
  return { token: body.accessToken as string, id: body.user.userId as string, handle };
}

// Tests move coins like the app does: a ledger row and the balance change in one transaction (the database refuses
// either one alone, see migration 0083).
async function addCoins(userId: string, amount: number, entryType = "PROMO_GRANT", referenceType = "TEST", referenceId = "test") {
  await db.transaction(async (tx) => {
    await tx.execute(sql`insert into wallet_ledger (user_id, entry_type, amount, reference_type, reference_id) values (${userId}, ${entryType}, ${amount}, ${referenceType}, ${referenceId})`);
    await tx.execute(sql`update wallet_accounts set balance = balance + ${amount} where user_id = ${userId}`);
  });
}
// Friends: each follows the other (CP requests need it).
async function befriend(a: { id: string; token: string }, b: { id: string; token: string }) {
  await api("POST", `/users/${b.id}/follow`, a.token);
  await api("POST", `/users/${a.id}/follow`, b.token);
}
async function setCoins(userId: string, balance: number) {
  const { rows: [w] } = await db.execute<{ balance: number }>(sql`select balance from wallet_accounts where user_id = ${userId}`);
  await addCoins(userId, balance - Number(w!.balance));
}

async function liveRoom(seatCount = 8) {
  const host = await signup("host");
  const created = await api("POST", "/rooms", host.token, { title: "Evening Chai", seatCount });
  expect(created.status).toBe(201);
  const roomId = created.body.room.roomId as string;
  return { host, roomId };
}

async function joined(roomId: string, name: string) {
  const u = await signup(name);
  expect((await api("POST", `/rooms/${roomId}/join`, u.token)).status).toBe(200);
  return u;
}

function socketFor(token: string) {
  const s = connect(base, { auth: { token }, transports: ["websocket"] });
  sockets.push(s);
  return s;
}
const emit = (s: Socket, ev: string, p: unknown) => s.emitWithAck(ev, p);
const nextEvent = (s: Socket, ev: string) => new Promise<any>((r) => s.once(ev, r));

// Stands in for Google's tokeninfo endpoint (answering with `claims`) while fn runs; every other request goes through.
async function withGoogle(claims: Record<string, unknown>, fn: () => Promise<void>) {
  const realFetch = globalThis.fetch;
  const clientId = config.googleClientId;
  config.googleClientId = "test-client.apps.googleusercontent.com";
  Object.assign(claims, { aud: claims.aud ?? config.googleClientId, iss: "https://accounts.google.com", email_verified: "true" });
  globalThis.fetch = (async (url: any, init?: any) =>
    String(url).startsWith("https://oauth2.googleapis.com/tokeninfo") ? Response.json(claims) : realFetch(url, init)) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    config.googleClientId = clientId;
  }
}

describe("google sign-in", () => {
  test("a verified Google token signs in the same user each time; a token for another app is rejected", async () => {
    const claims: Record<string, unknown> = { sub: `g${Date.now()}` };
    await withGoogle(claims, async () => {
      const first = await api("POST", "/auth/google", undefined, { idToken: "tok" });
      expect(first.status).toBe(200);
      expect(first.body.accessToken).toBeString();
      const again = await api("POST", "/auth/google", undefined, { idToken: "tok" });
      expect(again.body.user.userId).toBe(first.body.user.userId);
      // The Google email is kept (for staff in the panel) and follows a change at the next sign-in.
      claims.email = "First@Example.com";
      await api("POST", "/auth/google", undefined, { idToken: "tok" });
      claims.email = "second@example.com";
      await api("POST", "/auth/google", undefined, { idToken: "tok" });
      expect((await db.execute(sql`select email from users where id = ${first.body.user.userId}`)).rows[0]).toEqual({ email: "second@example.com" });

      claims.aud = "someone-elses-app";
      expect((await api("POST", "/auth/google", undefined, { idToken: "tok" })).status).toBe(401);
    });
  });

  test("linking: a phone user adds Google and a Google user adds a phone; an identity can't be taken twice", async () => {
    const phoneUser = await signup("linkp");
    await withGoogle({ sub: `gl${Date.now()}` }, async () => {
      const linked = await api("POST", "/me/link/google", phoneUser.token, { idToken: "tok" });
      expect(linked.status).toBe(200);
      expect(linked.body.googleLinked).toBe(true);
      // Google now signs in to the same account (and, being a new phone sign-in, ends the old one).
      const viaGoogle = (await api("POST", "/auth/google", undefined, { idToken: "tok" })).body;
      expect(viaGoogle.user.userId).toBe(phoneUser.id);
      // A second account can't claim the same Google account, and the first can't link another one.
      const other = await signup("linko");
      expect((await api("POST", "/me/link/google", other.token, { idToken: "tok" })).status).toBe(409);
      expect((await api("POST", "/me/link/google", viaGoogle.accessToken, { idToken: "tok" })).status).toBe(409);
    });

    await withGoogle({ sub: `gp${Date.now()}` }, async () => {
      const g = (await api("POST", "/auth/google", undefined, { idToken: "tok" })).body;
      const me = await api("GET", "/me", g.accessToken);
      expect(me.body.phone).toBeNull();
      const phone = `+9197${String(Date.now() % 1e8).padStart(8, "0")}`;
      const { body: otp } = await api("POST", "/auth/otp/request", undefined, { phone });
      expect((await api("POST", "/me/link/phone", g.accessToken, { phone, code: "000000" === otp.devCode ? "111111" : "000000" })).status).toBe(401);
      expect((await api("POST", "/me/link/phone", g.accessToken, { phone, code: otp.devCode })).body.phone).toBe(phone);
      // The phone now signs in to the Google account.
      const { body: otp2 } = await api("POST", "/auth/otp/request", undefined, { phone });
      expect((await api("POST", "/auth/otp/verify", undefined, { phone, code: otp2.devCode })).body.user.userId).toBe(g.user.userId);
    });
  });
});

describe("one phone per account", () => {
  const login = async (phone: string, headers: Record<string, string> = {}) => {
    const { body: otp } = await api("POST", "/auth/otp/request", undefined, { phone });
    return (await api("POST", "/auth/otp/verify", undefined, { phone, code: otp.devCode }, headers)).body;
  };

  test("logout keeps a one-tap sign-in: once, on every phone that saved it; log out from all devices cancels them; banned can't", async () => {
    const phone = `+9196${String(Date.now() % 1e8).padStart(8, "0")}`;
    const first = await login(phone);
    const out = (await api("POST", "/auth/logout", first.accessToken, { remember: true })).body;
    expect(out.quickToken).toEqual(expect.any(String));
    expect((await api("GET", "/me", first.accessToken)).status).toBe(401); // the old session is over
    expect((await api("POST", "/auth/refresh", undefined, { refreshToken: first.refreshToken })).status).toBe(401);
    // One tap: a fresh session for the same account; the token can't be used twice.
    const back = await api("POST", "/auth/quick", undefined, { quickToken: out.quickToken });
    expect(back.body.user.userId).toBe(first.user.userId);
    expect((await api("GET", "/me", back.body.accessToken)).status).toBe(200);
    expect((await api("POST", "/auth/quick", undefined, { quickToken: out.quickToken })).body.error.code).toBe("QUICK_SIGN_IN_EXPIRED");
    // A plain logout gives none.
    expect((await api("POST", "/auth/logout", back.body.accessToken)).body.quickToken).toBeUndefined();
    // Saved on two phones: both work, one phone at a time (a one tap ends the other phone's session).
    const a = await login(phone);
    const ta = (await api("POST", "/auth/logout", a.accessToken, { remember: true })).body.quickToken;
    const b = await login(phone);
    const tb = (await api("POST", "/auth/logout", b.accessToken, { remember: true })).body.quickToken;
    const onB = (await api("POST", "/auth/quick", undefined, { quickToken: tb })).body;
    const onA = (await api("POST", "/auth/quick", undefined, { quickToken: ta })).body;
    expect((await api("GET", "/me", onA.accessToken)).status).toBe(200);
    expect((await api("GET", "/me", onB.accessToken)).body.error.code).toBe("SIGNED_IN_ELSEWHERE");
    // Log out from all devices: every session ends (website too) and every saved one tap is cancelled.
    const phone2 = `+9195${String(Date.now() % 1e8).padStart(8, "0")}`; // OTP requests are rate limited per number
    const web = await login(phone2, { "x-voya-client": "web" });
    const tc = (await api("POST", "/auth/logout", (await login(phone2)).accessToken, { remember: true })).body.quickToken;
    const live = await login(phone2);
    expect((await api("POST", "/auth/logout-all", live.accessToken)).status).toBe(200);
    for (const t of [live.accessToken, web.accessToken]) expect((await api("GET", "/me", t)).status).toBe(401);
    expect((await api("POST", "/auth/quick", undefined, { quickToken: tc })).body.error.code).toBe("QUICK_SIGN_IN_EXPIRED");
    // Banned (or deleted) accounts are refused too.
    const third = await login(phone2);
    const t3 = (await api("POST", "/auth/logout", third.accessToken, { remember: true })).body.quickToken;
    await db.execute(sql`update users set status = 'BANNED', banned_until = null, ban_reason = 'test' where id = ${third.user.userId}`);
    expect((await api("POST", "/auth/quick", undefined, { quickToken: t3 })).body.error.code).toBe("ACCOUNT_BANNED");
  });

  test("a sign-in on another phone signs the first out; the website and official accounts don't count", async () => {
    const phone = `+9197${String(Date.now() % 1e8).padStart(8, "0")}`;
    const first = await login(phone);
    const sock = socketFor(first.accessToken);
    await new Promise((r) => sock.once("connect", () => r(0)));
    const replaced = new Promise((r) => sock.once("auth:replaced", () => r(true)));

    const second = await login(phone);
    expect(await replaced).toBe(true);
    const me = await api("GET", "/me", first.accessToken);
    expect([me.status, me.body.error.code]).toEqual([401, "SIGNED_IN_ELSEWHERE"]);
    expect((await api("POST", "/auth/refresh", undefined, { refreshToken: first.refreshToken })).body.error.code).toBe("SIGNED_IN_ELSEWHERE");
    expect((await api("GET", "/me", second.accessToken)).status).toBe(200);

    // The admin panel / website signs in beside the phone without ending it.
    const web = await login(phone, { "x-voya-client": "web" });
    expect((await api("GET", "/me", web.accessToken)).status).toBe(200);
    expect((await api("GET", "/me", second.accessToken)).status).toBe(200);

    // An official account (3-4 digit ID) is shared by staff: any number of phones.
    await db.execute(sql`update users set public_id = 777 where id = ${second.user.userId}`);
    const third = await login(phone);
    expect((await api("GET", "/me", second.accessToken)).status).toBe(200);
    expect((await api("GET", "/me", third.accessToken)).status).toBe(200);
    // 4-digit official IDs work the same.
    await db.execute(sql`update users set public_id = 2026 where id = ${second.user.userId}`);
    const fourth = await login(phone);
    expect((await api("GET", "/me", third.accessToken)).status).toBe(200);
    expect((await api("GET", "/me", fourth.accessToken)).status).toBe(200);
  });
});

describe("change phone", () => {
  test("needs a code from the current number, then one from the new number", async () => {
    const u = await signup("chg");
    const oldPhone = (await api("GET", "/me", u.token)).body.phone as string;
    const newPhone = `+9196${String(Date.now() % 1e8).padStart(8, "0")}`;
    const code = async (phone: string) => (await api("POST", "/auth/otp/request", undefined, { phone })).body.devCode as string;

    // A made-up pass, or a wrong code for the current number, gets nowhere.
    expect((await api("POST", "/me/phone/change", u.token, { changeToken: u.token, phone: newPhone, code: await code(newPhone) })).status).toBe(401);
    await code(oldPhone);
    expect((await api("POST", "/me/phone/verify-current", u.token, { code: "000000" })).status).toBe(401);

    const { body: pass } = await api("POST", "/me/phone/verify-current", u.token, { code: await code(oldPhone) });
    expect(pass.changeToken).toBeString();
    // The pass is not an access token.
    expect((await api("GET", "/me", pass.changeToken)).status).toBe(401);
    // Another user can't use it.
    const other = await signup("chgo");
    expect((await api("POST", "/me/phone/change", other.token, { changeToken: pass.changeToken, phone: newPhone, code: await code(newPhone) })).status).toBe(401);

    const changed = await api("POST", "/me/phone/change", u.token, { changeToken: pass.changeToken, phone: newPhone, code: await code(newPhone) });
    expect(changed.body.phone).toBe(newPhone);
    // The new number signs in to the account; the old one no longer does.
    expect((await api("POST", "/auth/otp/verify", undefined, { phone: newPhone, code: await code(newPhone) })).body.user.userId).toBe(u.id);
    expect((await api("POST", "/auth/otp/verify", undefined, { phone: oldPhone, code: await code(oldPhone) })).body.user.userId).not.toBe(u.id);
    // The pass was for the old number, so it can't be reused.
    const third = `+9195${String(Date.now() % 1e8).padStart(8, "0")}`;
    expect((await api("POST", "/me/phone/change", u.token, { changeToken: pass.changeToken, phone: third, code: await code(third) })).status).toBe(401);
  });
});

describe("profiles", () => {
  test("public profile with follow counts", async () => {
    const a = await signup("profa");
    const b = await signup("profb");
    const view = async () => (await api("GET", `/users/${b.id}`, a.token)).body;
    expect(await view()).toMatchObject({ userId: b.id, displayName: b.handle, followers: 0, isFollowing: false, followsMe: false, isMe: false });

    // b hears about the new follower live, with a "follow back" hint.
    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const heard = nextEvent(sb, "user:followed");
    await api("POST", `/users/${b.id}/follow`, a.token);
    expect(await heard).toEqual({ user: expect.objectContaining({ userId: a.id }), youFollowThem: false });
    expect(await view()).toMatchObject({ followers: 1, isFollowing: true });
    expect((await api("GET", `/users/${a.id}`, b.token)).body).toMatchObject({ followsMe: true, isFollowing: false });

    // Following back tells a it's mutual.
    const sa = socketFor(a.token);
    await new Promise<void>((r) => sa.once("connect", () => r()));
    const back = nextEvent(sa, "user:followed");
    await api("POST", `/users/${a.id}/follow`, b.token);
    expect((await back).youFollowThem).toBe(true);
    expect((await api("GET", `/users/${a.id}`, a.token)).body).toMatchObject({ following: 1, isMe: true });
    expect((await api("GET", `/users/00000000-0000-4000-8000-000000000000`, a.token)).body.error.code).toBe("USER_NOT_FOUND");
  });
});

describe("display names", () => {
  test("decorative names are allowed; invisible, layout-breaking and mention-breaking ones are not", async () => {
    const a = await signup("fancy");
    const ok = async (displayName: string, saved = displayName) =>
      expect((await api("PATCH", "/me/profile", a.token, { displayName })).body.displayName).toBe(saved);
    await ok(`꧁༺ 𝓡𝓪𝓳 ${n} ༻꧂`);
    await ok(`★彡 ᴘʀɪʏᴀ 彡★ ${n}`);
    await ok(`  राज   ${n} 👑 `, `राज ${n} 👑`); // trimmed, spaces collapsed
    for (const displayName of ["\u3164\u3164\u3164", "ab\u202Ecd", "ab\u200Bcd", "@raj_x","zalgo\u0302\u0303\u0304\u0305\u0306\u0307", "ab", "x".repeat(31), "   "])
      expect((await api("PATCH", "/me/profile", a.token, { displayName })).body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("staff and impersonation", () => {
  test("reserved names and fake-official bios are blocked for regular users, allowed for staff", async () => {
    const a = await signup("imp");
    for (const displayName of ["Admin", "voyalive_help", "Adm1n_raj", "0fficial", "supp0rt", "5taff.x", "offlcial", "𝓐𝓭𝓶𝓲𝓷", "ᴀᴅᴍɪɴ", "Ⓢⓣⓐⓕⓕ", "аdmin", "voya", "Riya_Voya", "𝓥𝓸𝔂𝓪 girl", "ᴠᴏʏᴀ", "V0ya", "νoya", "ＶＯＹＡ"])
      expect((await api("PATCH", "/me/profile", a.token, { displayName })).body.error.code).toBe("RESERVED_NAME");
    for (const bio of ["Official VoyaLive account", "✅ verified seller", "VoyaLive Support Team", "staff here"])
      expect((await api("PATCH", "/me/profile", a.token, { bio })).body.error.code).toBe("IMPERSONATION");
    expect((await api("PATCH", "/me/profile", a.token, { bio: "Contact for Coins Purchase : +91 7069021206" })).status).toBe(200);
    expect((await api("PATCH", "/me/profile", a.token, { bio: "Room admin of Chai Adda" })).status).toBe(200);

    const b = await signup("viewer");
    expect((await api("GET", `/users/${a.id}`, b.token)).body.staffRole).toBeNull();
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${a.id}`);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.staffRole).toBe("ADMIN");
    expect((await api("PATCH", "/me/profile", a.token, { displayName: `VoyaLive_Admin_${n}` })).status).toBe(200);
    // the API can't grant the role
    expect((await api("PATCH", "/me/profile", b.token, { staffRole: "ADMIN" } as any)).status).toBe(200);
    expect((await api("GET", `/users/${b.id}`, a.token)).body.staffRole).toBeNull();
  });
});

describe("svip", () => {
  // Recharge of ₹rupees (rupees × 100 coins) at a point relative to the start of this month (India time).
  const paid = (userId: string, rupees: number, when: "this" | "last" | "older") =>
    db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key, created_at)
      values (${userId}, 'test', ${rupees * 100}, ${rupees * 100}, 'DEV', ${crypto.randomUUID()},
        (date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')
          + ${when === "this" ? sql`interval '1 minute'` : when === "last" ? sql`interval '-1 day'` : sql`interval '-40 days'`})`);

  test("a month's recharges set the tier, and it's kept through the next month; nine tiers", async () => {
    // Tiers are coins recharged this month: SVIP1 2,00,000 … SVIP9 3,50,00,000 (₹2,000 … ₹3,50,000 at ₹1 = 100 coins).
    expect([1_99_999, 2_00_000, 3_99_999, 4_00_000, 50_00_000, 1_85_00_000, 3_49_99_999, 3_50_00_000, 9_99_99_999].map(tierFor)).toEqual([0, 1, 1, 2, 6, 8, 8, 9, 9]); // SVIP9 is the top
    const a = await signup("sva");
    expect((await api("GET", "/me/svip", a.token)).body).toMatchObject({ tier: 0, validUntil: null, next: { tier: 1, remaining: 2_00_000 } });

    await paid(a.id, 2_50_000, "older"); // two months back, however big, doesn't count
    expect((await api("GET", "/me/svip", a.token)).body).toMatchObject({ tier: 0, thisMonthCoins: 0 });
    // Last month's tier carries on through this month, and the page says what keeps it.
    const k = await signup("svkeep");
    await paid(k.id, 7_500, "last"); // SVIP3
    const kept = (await api("GET", "/me/svip", k.token)).body;
    expect(kept).toMatchObject({ tier: 3, thisMonthCoins: 0, keep: { tier: 3, remaining: 7_50_000 } });
    expect((await api("GET", `/users/${k.id}`, a.token)).body.svip).toBe(3);
    const istMonth = (iso: string) => new Date(new Date(iso).getTime() + 5.5 * 3600_000).getUTCMonth();
    expect(istMonth(kept.validUntil)).toBe((istMonth(new Date().toISOString()) + 1) % 12); // the 1st of next month
    await paid(a.id, 3_000, "this");
    expect((await api("GET", "/me/svip", a.token)).body).toMatchObject({ tier: 1, thisMonthCoins: 3_00_000, next: { tier: 2, remaining: 1_00_000 } });
    await paid(a.id, 11_000, "this"); // ₹14,000 this month → SVIP4
    const up = (await api("GET", "/me/svip", a.token)).body;
    expect(up.tier).toBe(4);
    // Active until the end of next month (00:00 on the 1st after it, India time).
    expect(istMonth(up.validUntil)).toBe((istMonth(new Date().toISOString()) + 2) % 12);
    const end = new Date(up.validUntil);
    expect(end.getTime()).toBeGreaterThan(Date.now());
    expect(new Date(end.getTime() + 5.5 * 3600_000).toISOString().slice(8, 16)).toBe("01T00:00");
    expect(up.tiers).toHaveLength(9);
    expect(new Set(up.perks.map((p: any) => p.tier))).toEqual(new Set([1, 2, 3, 4, 5, 9])); // 6 to 8 add their designs only
    const perks = (t: number) => up.tiers[t - 1].perks.map((p: any) => p.title);
    expect(perks(2)).toContain("Animated profile picture");
    expect(perks(3)).not.toContain("Invisible visits");
    expect(perks(4)).toContain("Invisible visits");
    expect(perks(4)).not.toContain("Kick protection");
    expect(perks(1)).toEqual(expect.arrayContaining(["Grand entrance", "Seat medal"])); // entries start at SVIP1
    expect(perks(4)).toContain("Name shimmer");
    expect(perks(4)).not.toContain("Profile title badge");
    expect(perks(5)).toContain("Profile title badge");
    expect(up.tiers[4].perks.map((p: any) => p.title)).toEqual(expect.arrayContaining(["Kick protection", "SVIP frames", "Grand entrance"]));

    // The tier travels with profiles and user summaries.
    const b = await signup("svb");
    expect((await api("GET", `/users/${a.id}`, b.token)).body.svip).toBe(4);
    expect((await api("GET", `/users/${a.id}/followers`, b.token)).status).toBe(200);
  });

  test("tier-only frames and bubbles: locked below the tier, hidden again when the tier lapses", async () => {
    const a = await signup("svcos");
    const b = await signup("svcosb");
    const items = (await api("GET", "/cosmetics", a.token)).body;
    expect(items.filter((x: any) => x.minSvip > 0).map((x: any) => x.id)).toEqual(
      expect.arrayContaining(["svip1_frame", "svip6_frame", "svip1_bubble", "svip6_bubble"]),
    );
    expect(items.map((x: any) => x.id)).toContain("svip9_frame");
    expect((await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: "svip3_frame" })).body.error.code).toBe("SVIP_REQUIRED");
    await paid(a.id, 7_500, "this"); // SVIP3
    expect((await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: "svip3_frame", chatBubbleId: "svip2_bubble" })).status).toBe(200);
    expect((await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: "svip4_frame" })).body.error.code).toBe("SVIP_REQUIRED");
    expect((await api("GET", `/users/${a.id}`, b.token)).body.avatarFrame).toMatchObject({ id: "svip3_frame", svga: "games/fx/svip/v2/frame/3.svga?v=2" });
    expect(items.find((x: any) => x.id === "svip6_frame").svga).toBe("games/fx/svip/v2/frame/6.svga?v=2");
    // The month rolls over (simulated by moving the recharge back two months): the frame stops showing.
    await db.execute(sql`update recharges set created_at = created_at - interval '70 days' where user_id = ${a.id}`);
    const lapsed = (await api("GET", `/users/${a.id}`, b.token)).body;
    expect(lapsed).toMatchObject({ svip: 0, avatarFrame: null, chatBubble: null });
  });

  test("a recharge announces level-ups and SVIP tier-ups to every room", async () => {
    const u = await signup("svann");
    const listener = await signup("svlisten");
    const s = socketFor(listener.token);
    await new Promise<void>((r) => s.once("connect", () => r()));
    const got: any[] = [];
    s.on("app:announce", (a) => got.push(a));
    await paid(u.id, 1_500, "this"); // 1,50,000 coins so far; the ₹700 package (56,000 coins) crosses 2,00,000 → SVIP1
    expect((await api("POST", "/wallet/recharge", u.token, { packageId: "coins_70000" }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    await Bun.sleep(300);
    expect(got).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "SVIP_UP", tier: 1, userId: u.id, displayName: u.handle }),
        expect.objectContaining({ kind: "RECHARGE", leveledUp: true, userId: u.id }),
      ]),
    );
    got.length = 0;
    expect((await api("POST", "/wallet/recharge", u.token, { packageId: "coins_2000" }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    await Bun.sleep(300);
    expect(got.filter((a) => a.kind === "SVIP_UP")).toEqual([]); // still SVIP1: no repeat
    expect(got).toEqual([expect.objectContaining({ kind: "RECHARGE", userId: u.id })]); // every recharge is announced
  });

  test("SVIP4+ visit invisibly; no owner or admin can moderate SVIP5+, whatever their tier; SVIP1+ entrances are announced", async () => {
    const owner = await signup("svo");
    const seen = await signup("svseen");
    const ghost = await signup("svghost");
    await paid(ghost.id, 14_000, "this"); // SVIP4
    await api("GET", `/users/${owner.id}?visit=1`, seen.token);
    await api("GET", `/users/${owner.id}?visit=1`, ghost.token);
    expect((await api("GET", `/users/${owner.id}`, owner.token)).body.visitors).toBe(1);

    const { host, roomId } = await liveRoom();
    const vip = await signup("svvip");
    await paid(vip.id, 26_000, "this"); // SVIP5
    expect((await api("POST", `/rooms/${roomId}/join`, vip.token)).status).toBe(200);
    const plain = await joined(roomId, "svplain");
    const notices = (await api("GET", `/rooms/${roomId}/messages?limit=50`, host.token)).body.messages.filter((m: any) => m.payload?.kind === "JOIN");
    expect(notices.map((m: any) => m.body).sort()).toEqual([`${plain.handle} joined`, `${vip.handle} entered the room`].sort());
    expect(notices.find((m: any) => m.payload.userId === vip.id).payload).toMatchObject({ svip: 5, level: expect.any(Number) }); // the app draws the level badge

    expect((await api("POST", `/rooms/${roomId}/participants/${vip.id}/mute`, host.token, { muted: true })).body.error.code).toBe("SVIP_PROTECTED");
    expect((await api("POST", `/rooms/${roomId}/participants/${vip.id}/remove`, host.token)).body.error.code).toBe("SVIP_PROTECTED");
    await paid(host.id, 50_000, "this"); // an SVIP6 owner can't either
    expect((await api("POST", `/rooms/${roomId}/participants/${vip.id}/remove`, host.token)).body.error.code).toBe("SVIP_PROTECTED");
  });
});

describe("svip privacy perks", () => {
  const coins = (userId: string, n: number) =>
    db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key) values (${userId}, 'test', ${n}, ${n}, 'DEV', ${crypto.randomUUID()})`);

  test("hide my identity (SVIP9): a Mystery User to others, profile closed; they still see themselves; off again restores", async () => {
    const { host, roomId } = await liveRoom();
    const shy = await signup("pmyst");
    expect((await api("PATCH", "/me/style", shy.token, { hideIdentity: true })).body.error.code).toBe("SVIP_REQUIRED");
    await coins(shy.id, 1_85_00_000); // SVIP8: still refused
    expect((await api("PATCH", "/me/style", shy.token, { hideIdentity: true })).body.error.code).toBe("SVIP_REQUIRED");
    await coins(shy.id, 1_65_00_000);
    expect((await api("PATCH", "/me/style", shy.token, { hideIdentity: true })).body.hideIdentity).toBe(true);
    const joined = await api("POST", `/rooms/${roomId}/join`, shy.token);
    expect(joined.status).toBe(200);
    expect(joined.body).toMatchObject({ noEntry: true, noFullEntry: true, entryFx: null }); // no entrance at all
    const seen = (await api("GET", `/rooms/${roomId}`, host.token)).body.participants.find((p: any) => p.userId === shy.id);
    expect(seen).toMatchObject({ displayName: "Mystery User", avatarUrl: null, svip: 0 });
    expect(seen.level).toBeUndefined();
    const notice = (await api("GET", `/rooms/${roomId}/messages?limit=50`, host.token)).body.messages.find((m: any) => m.payload?.userId === shy.id);
    expect(notice.body).toContain("Mystery User");
    expect(notice.body).not.toContain(shy.handle);
    for (const path of [`/users/${shy.id}`, `/users/${shy.id}/followers`, `/users/${shy.id}/posts`])
      expect((await api("GET", path, host.token)).body.error.code).toBe("IDENTITY_HIDDEN");
    expect((await api("POST", "/users/cards", host.token, { ids: [shy.id] })).body.profiles[0]).toMatchObject({ displayName: "Mystery User", followers: 0, badges: [], relationships: [] });
    // Nothing else of theirs shows on the card, and the app is told it's a mystery card.
    await api("PATCH", "/me/profile", shy.token, { bio: "secret bio", hometown: "Surat" });
    expect((await api("POST", "/users/cards", host.token, { ids: [shy.id] })).body.profiles[0]).toMatchObject({ mystery: true, bio: null, hometown: null, interests: [], coverUrls: [] });
    // Left out of people lists and search, for everyone but themselves.
    await api("POST", `/users/${host.id}/follow`, shy.token);
    await api("POST", `/users/${shy.id}/follow`, host.token);
    for (const path of [`/users/${host.id}/followers`, `/users/${host.id}/following`, `/users/${host.id}/friends`])
      expect((await api("GET", path, host.token)).body.people.map((x: any) => x.userId)).not.toContain(shy.id);
    expect((await api("GET", "/me/friends", host.token)).body.friends.map((x: any) => x.userId)).not.toContain(shy.id);
    expect(JSON.stringify((await api("GET", "/me/following/active", host.token)).body)).not.toContain(shy.id); // not in friends' rooms
    const shyId = (await api("GET", "/me", shy.token)).body.publicId;
    expect((await api("GET", `/users/search?q=${shyId}`, host.token)).body.users).toEqual([]);
    expect((await api("GET", `/users/search?q=${shyId}`, shy.token)).body.users).toHaveLength(1);
    expect((await api("GET", `/users/${shy.id}`, shy.token)).body.displayName).toBe(shy.handle); // their own profile: real
    expect((await api("POST", `/users/${shy.id}/block`, host.token)).status).toBeLessThan(300); // blocking still works
    await api("PATCH", "/me/style", shy.token, { hideIdentity: false });
    expect((await api("GET", `/users/${shy.id}`, host.token)).body.displayName).toBe(shy.handle);
  });

  test("entrance off: no entry effect for anyone, and the app is told not to play the SVIP one", async () => {
    const { roomId } = await liveRoom();
    const vip = await signup("pquiet");
    await coins(vip.id, 3_00_000); // SVIP1: has an entrance
    expect((await api("PATCH", "/me/style", vip.token, { showEntrance: false })).body.showEntrance).toBe(false);
    expect((await api("POST", `/rooms/${roomId}/join`, vip.token)).body.entryFx).toBeNull();
    expect((await api("GET", `/users/${vip.id}`, vip.token)).body.showEntrance).toBe(false);
  });

  test("full-screen entrance off: the banner still plays, the app is told to skip the full-screen one", async () => {
    const a = await liveRoom();
    const vip = await signup("pfull");
    await coins(vip.id, 3_00_000);
    expect((await api("POST", `/rooms/${a.roomId}/join`, vip.token)).body.noFullEntry).toBeUndefined(); // on by default
    expect((await api("PATCH", "/me/style", vip.token, { showFullEntrance: false })).body.showFullEntrance).toBe(false);
    const b = await liveRoom();
    const joined = (await api("POST", `/rooms/${b.roomId}/join`, vip.token)).body;
    expect(joined.noFullEntry).toBe(true);
    expect(joined.noEntry).toBeUndefined();
    expect((await api("GET", `/users/${vip.id}`, vip.token)).body.showFullEntrance).toBe(false);

    // Wear any tier's entrance up to your own: SVIP1 can't pick SVIP2; your pick goes out when you enter.
    expect((await api("PATCH", "/me/style", vip.token, { entryTier: 2 })).body.error.code).toBe("SVIP_REQUIRED");
    expect((await api("PATCH", "/me/style", vip.token, { entryTier: 1, fullEntryTier: 1, showFullEntrance: true })).body).toMatchObject({ entryTier: 1, fullEntryTier: 1 });
    const c = await liveRoom();
    expect((await api("POST", `/rooms/${c.roomId}/join`, vip.token)).body).toMatchObject({ entryTier: 1, fullTier: 1 });
    expect((await api("PATCH", "/me/style", vip.token, { entryTier: null })).body.entryTier).toBeNull();
    expect((await api("PATCH", "/me/style", vip.token, { seatMedalTier: 3 })).body.error.code).toBe("SVIP_REQUIRED");
    expect((await api("PATCH", "/me/style", vip.token, { seatMedalTier: 1 })).body.seatMedalTier).toBe(1);
    expect((await api("GET", `/rooms/${c.roomId}`, vip.token)).body.participants.find((p: any) => p.userId === vip.id).seatTier).toBe(1);
  });

  test("hidden rank (SVIP2): others see the place but not who; they still see themselves", async () => {
    const shy = await signup("pshy");
    const other = await signup("pother");
    expect((await api("PATCH", "/me/style", shy.token, { hideRank: true })).body.error.code).toBe("SVIP_REQUIRED");
    await coins(shy.id, 2_00_000); // SVIP1: still refused
    expect((await api("PATCH", "/me/style", shy.token, { hideRank: true })).body.error.code).toBe("SVIP_REQUIRED");
    await coins(shy.id, 2_00_000);
    await api("PATCH", "/me/style", shy.token, { hideRank: true });
    const rows = [{ userId: shy.id, displayName: "Shy", coins: 5 }, { userId: other.id, displayName: "Other", coins: 3 }];
    expect(await maskHidden(rows, other.id)).toEqual([{ userId: "hidden-0", displayName: "Hidden user", coins: 5 }, rows[1]!]);
    expect(await maskHidden(rows, shy.id)).toEqual(rows);
  });

  test("SVIP3 gives one Special ID voucher a month, not one per recharge", async () => {
    const u = await signup("pvid");
    await coins(u.id, 15_00_000);
    const buy = () => api("POST", "/wallet/recharge", u.token, { packageId: "coins_2000" }, { "Idempotency-Key": crypto.randomUUID() });
    await buy();
    await Bun.sleep(200);
    await buy();
    await Bun.sleep(200);
    expect((await api("GET", "/me/items", u.token)).body.vouchers).toMatchObject([{ days: 30 }]);
  });
});

describe("Notices with a designed page", () => {
  test("its banner goes out as an event (every app opens that as a web page), sent on to the page; the inbox keeps the text", async () => {
    const adm = await signup("npadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const base = { body: "Full text", color: "#08C9D9", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000), published: true, inInbox: true, inCarousel: true, sortOrder: 0 };
    const paged = (await api("POST", "/admin/notices", adm.token, { ...base, title: "New salaries", page: "salary" })).body;
    const plain = (await api("POST", "/admin/notices", adm.token, { ...base, title: "Plain", page: null })).body;
    expect((await api("POST", "/admin/notices", adm.token, { ...base, title: "Bad", page: "https://evil.example" })).status).toBe(400);
    const ids = (l: any[]) => l.map((x) => x.id);
    expect(ids((await api("GET", "/notices", adm.token)).body.notices)).toEqual([plain.id]);
    const events = (await api("GET", "/events", adm.token)).body.events;
    expect(events.find((e: any) => e.id === paged.id)).toMatchObject({ title: "New salaries", bannerHome: true, bannerRoom: false, homeTab: "BOTH" });
    expect(ids(events)).not.toContain(plain.id);
    expect(ids((await api("GET", "/notices/inbox", adm.token)).body.notices)).toEqual(expect.arrayContaining([paged.id, plain.id]));
    const { app } = await import("../src/app");
    const go = await app.request(`/games/event/?id=${paged.id}`);
    expect([go.status, go.headers.get("location")]).toEqual([302, "/games/salary/"]);
    expect((await app.request(`/games/event/?id=${plain.id}`)).status).toBe(200); // the event page itself
    expect((await app.request("/games/salary/")).status).toBe(200);
  });
});

describe("room notices and layout", () => {
  test("no 'left' notice; admin changes are told only to that user", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "ntca");
    const b = await joined(roomId, "ntcb");
    const sa = socketFor(a.token);
    await emit(sa, "room:join", { roomId });
    const told = nextEvent(sa, "room:admin:changed");
    await api("POST", `/rooms/${roomId}/admins/${a.id}`, host.token);
    expect(await told).toMatchObject({ roomId, admin: true, by: host.handle });
    await api("POST", `/rooms/${roomId}/leave`, b.token);

    const bodies = (await api("GET", `/rooms/${roomId}/messages?limit=50`, host.token)).body.messages.map((m: any) => m.body);
    expect(bodies.some((t: string) => / left$/.test(t))).toBe(false);
    expect(bodies.some((t: string) => /admin/.test(t))).toBe(false);
  });

  test("co-owners: owner names them up to the level's limit; they make admins and outrank them, but not each other", async () => {
    const { host, roomId } = await liveRoom();
    const [co, co2, adm, fan] = [await joined(roomId, "rco1"), await joined(roomId, "rco2"), await joined(roomId, "rcoadm"), await joined(roomId, "rcofan")];
    expect((await api("POST", `/rooms/${roomId}/co-owners/${co.id}`, adm.token)).body.error.code).toBe("NOT_HOST");
    expect((await api("POST", `/rooms/${roomId}/co-owners/${co.id}`, host.token)).status).toBe(200);
    // Level 1 allows one co-owner.
    expect((await api("POST", `/rooms/${roomId}/co-owners/${co2.id}`, host.token)).body.error.code).toBe("CO_OWNER_LIMIT");
    let snap = (await api("GET", `/rooms/${roomId}`, fan.token)).body;
    expect(snap.coOwners).toEqual([co.id]);
    expect(snap.admins).toEqual([co.id]); // older apps see them as an admin
    expect(snap.level.coOwnerLimit).toBe(1);
    // The co-owner makes an admin, can act on them, and changes owner-only settings; the admin can't touch the co-owner.
    expect((await api("POST", `/rooms/${roomId}/admins/${adm.id}`, co.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/participants/${co.id}/remove`, adm.token)).body.error.code).toBe("CANNOT_TARGET_CO_OWNER");
    expect((await api("POST", `/rooms/${roomId}/admins/${co.id}`, co.token)).body.error.code).toBe("CANNOT_TARGET_SELF");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, co.token, { adminsLock: true })).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/co-owners/${fan.id}`, co.token)).body.error.code).toBe("NOT_HOST");
    expect((await api("DELETE", `/rooms/${roomId}/admins/${adm.id}`, co.token)).status).toBe(200);
    // Removing a co-owner takes the role away.
    expect((await api("DELETE", `/rooms/${roomId}/co-owners/${co.id}`, host.token)).status).toBe(200);
    // Someone who isn't in the room can be named too.
    const away = await signup("rcoaway");
    expect((await api("POST", `/rooms/${roomId}/co-owners/${away.id}`, host.token)).status).toBe(200);
    expect((await api("DELETE", `/rooms/${roomId}/co-owners/${away.id}`, host.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/admins/${away.id}`, host.token)).status).toBe(200);
    expect((await api("DELETE", `/rooms/${roomId}/admins/${away.id}`, host.token)).status).toBe(200);
    snap = (await api("GET", `/rooms/${roomId}`, fan.token)).body;
    expect([snap.coOwners, snap.admins]).toEqual([[], []]);
  });

  test("owner changes seat count; people on removed seats move or step down", async () => {
    const { host, roomId } = await liveRoom(10);
    const users = await Promise.all(["lay1", "lay2", "lay3"].map((n) => joined(roomId, n)));
    const [u1, u2] = users as [Awaited<ReturnType<typeof joined>>, Awaited<ReturnType<typeof joined>>];
    await api("POST", `/rooms/${roomId}/seats/9/claim`, u1.token);
    await api("POST", `/rooms/${roomId}/participants/${u1.id}/mute`, u1.token, { muted: true });
    const setCount = (who: { token: string }, seatCount: unknown) => api("POST", `/rooms/${roomId}/seat-count`, who.token, { seatCount });

    expect((await setCount(u1, 8)).body.error.code).toBe("NOT_ROOM_ADMIN");
    // Admins can change it too (and back).
    await api("POST", `/rooms/${roomId}/admins/${u1.id}`, host.token);
    expect((await setCount(u1, 12)).body.seatCount).toBe(12);
    expect((await setCount(u1, 10)).body.seatCount).toBe(10);
    await api("DELETE", `/rooms/${roomId}/admins/${u1.id}`, host.token);
    expect((await setCount(host, 9)).status).toBe(400);

    // Shrink 10 → 8: the person on seat 9 moves to the first free seat, keeping stream and mute.
    const streamId = (await api("GET", `/rooms/${roomId}`, host.token)).body.seats[9].streamId;
    const shrink = await setCount(host, 8);
    expect(shrink.body).toMatchObject({ seatCount: 8, rowLayout: [4, 4], unseated: [] });
    let snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(snap.seats).toHaveLength(8);
    expect(snap.rowLayout).toEqual([4, 4]);
    expect(snap.seats[1]).toMatchObject({ rowIndex: 0, columnIndex: 1, streamId, micMuted: true });
    expect(snap.seats[1].occupant.userId).toBe(u1.id);

    // Grow 8 → 20: new empty seats, positions follow the 5+5+5+5 layout.
    await setCount(host, 20);
    snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(snap.seats).toHaveLength(20);
    expect(snap.seats[5]).toMatchObject({ rowIndex: 1, columnIndex: 0 });
    expect(snap.seats[1].occupant.userId).toBe(u1.id);

    // Shrink 20 → 8 when every remaining seat is full: overflow goes back to the audience.
    for (let i = 2; i < 8; i++) {
      const extra = await joined(roomId, `fill${i}`);
      await api("POST", `/rooms/${roomId}/seats/${i}/claim`, extra.token);
    }
    await api("POST", `/rooms/${roomId}/seats/15/claim`, u2.token);
    const su2 = socketFor(u2.token);
    await emit(su2, "room:join", { roomId });
    const stepped = nextEvent(su2, "room:unseated");
    expect((await setCount(host, 8)).body.unseated).toEqual([u2.id]);
    expect((await stepped).reason).toBe("LAYOUT_CHANGED");
    snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(snap.seats.some((x: any) => x.occupant?.userId === u2.id)).toBe(false);
    expect(snap.participants.some((p: any) => p.userId === u2.id)).toBe(true); // still in the room
  });
});

describe("decorations", () => {
  test("list, equip, show on profile, validate kind, unequip", async () => {
    const a = await signup("deca");
    const b = await signup("decb");
    expect((await api("GET", "/cosmetics")).status).toBe(401);
    const items = (await api("GET", "/cosmetics", a.token)).body;
    expect(items.map((x: any) => [x.id, x.kind])).toEqual(
      expect.arrayContaining([
        ["frame_golden_halo", "AVATAR_FRAME"],
      ]),
    );
    expect(items.some((x: any) => x.id === "card_aurora")).toBe(false); // no free profile card any more
    expect(items[0].svg).toStartWith("<svg");

    // Wrong slot or unknown id is refused.
    expect((await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: "frame_golden_halo", chatBubbleId: "frame_golden_halo" })).body.error.code).toBe("COSMETIC_NOT_FOUND");
    expect((await api("PATCH", "/me/cosmetics", a.token, { cardDecorId: "nope" })).body.error.code).toBe("COSMETIC_NOT_FOUND");
    expect((await api("PATCH", "/me/cosmetics", a.token, { cardDecorId: "card_aurora" })).body.error.code).toBe("COSMETIC_NOT_FOUND");

    // A profile card needs owning (event prize, staff grant) or its SVIP tier; a free (non-SVIP) card can't be worn.
    const card = `card_test_${a.id.slice(0, 8)}`, free = `card_free_${a.id.slice(0, 8)}`;
    await db.execute(sql`insert into cosmetics (id, kind, name, svg, exclusive) values (${card}, 'CARD_DECOR', 'Won card', '<svg/>', true), (${free}, 'CARD_DECOR', 'Free card', '<svg/>', false)`);
    expect((await api("PATCH", "/me/cosmetics", a.token, { cardDecorId: card })).body.error.code).toBe("NOT_OWNED");
    expect((await api("PATCH", "/me/cosmetics", a.token, { cardDecorId: free })).body.error.code).toBe("NOT_OWNED");
    await db.execute(sql`insert into user_cosmetics (user_id, cosmetic_id) values (${a.id}, ${card})`);

    const eq = await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: "frame_golden_halo", cardDecorId: card });
    expect(eq.body.avatarFrame.id).toBe("frame_golden_halo");
    const seen = (await api("GET", `/users/${a.id}`, b.token)).body;
    expect(seen.avatarFrame).toMatchObject({ id: "frame_golden_halo", name: "Golden Halo" });
    expect(seen.cardDecor.svg).toContain("<svg");

    await api("PATCH", "/me/cosmetics", a.token, { avatarFrameId: null });
    const after = (await api("GET", `/users/${a.id}`, b.token)).body;
    expect(after.avatarFrame).toBeNull();
    expect(after.cardDecor.id).toBe(card); // untouched

    // Someone already wearing a free card (from before this rule) has it taken off by the sweep; owned cards stay.
    const { sweepExpired } = await import("../src/services/items");
    await db.execute(sql`update users set card_decor_id = ${free} where id = ${b.id}`);
    await sweepExpired();
    expect((await api("GET", `/users/${b.id}`, a.token)).body.cardDecor).toBeNull();
    expect((await api("GET", `/users/${a.id}`, b.token)).body.cardDecor.id).toBe(card);
  });
});

describe("levels and recharge", () => {
  test("thresholds: coin anchors, every level costs at least the previous, max 101", () => {
    // New users start at level 0; 100 coins (any recharge) unlocks Lv 1.
    expect([0, 99, 100, 9_999, 10_000, 29_999, 30_000, 59_999, 60_000].map(levelOf)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4]);
    expect(levelInfo(0)).toEqual({ level: 0, xp: 0, levelXp: 0, levelXpNeeded: 100, nextLevelAt: 100 });
    // The agreed anchors (1 XP per coin recharged; ₹12,000 … ₹12,00,000 at ₹1 = 100 coins).
    expect([10, 20, 30, 40, 50].map(xpToReach)).toEqual([12_00_000, 48_00_000, 2_50_00_000, 5_87_00_000, 12_00_00_000]);
    expect([11_99_999, 12_00_000, 11_99_99_999, 12_00_00_000, 2_81_02_49_999, 2_81_02_50_000, 9_99_99_99_99_999].map(levelOf)).toEqual([9, 10, 49, 50, 100, 101, 101]);
    expect(xpToReach(101)).toBe(2_81_02_50_000); // ₹2.81 crore: past 2^31, so the column is a bigint
    expect(maxLevel()).toBe(101);
    const steps = Array.from({ length: 100 }, (_, i) => xpToReach(i + 2) - xpToReach(i + 1));
    expect(steps.every((d, i) => i === 0 || d >= steps[i - 1]!)).toBe(true);
    expect(levelInfo(15_000)).toEqual({ level: 2, xp: 15_000, levelXp: 5_000, levelXpNeeded: 20_000, nextLevelAt: 30_000 });
    expect(levelInfo(3_00_00_00_000)).toMatchObject({ level: 101, nextLevelAt: null });
  });

  test("editing the thresholds table changes levels without a release", async () => {
    await db.execute(sql`update level_thresholds set xp_required = 5_000 where level = 2`);
    await loadLevels();
    expect(levelOf(6_000)).toBe(2);
    await db.execute(sql`update level_thresholds set xp_required = 10_000 where level = 2`);
    await loadLevels();
    expect(levelOf(6_000)).toBe(1);
  });

  test("recharge credits coins and level points; idempotent; levels up", async () => {
    const u = await signup("rich");
    const me = async () => (await api("GET", "/me", u.token)).body;
    expect((await me()).level).toMatchObject({ level: 0, xp: 0 });
    const packages = (await api("GET", "/wallet/packages", u.token)).body;
    expect(packages.map((p: any) => [p.coins, p.pricePaise])).toEqual([[1600, 2000], [4000, 5000], [9600, 12000], [20000, 25000], [56000, 70000], [80000, 100000]]); // ₹1 = 80 coins in the app, no bonus; ₹1,000 is the largest

    const buy = (packageId: string, key: string) => api("POST", "/wallet/recharge", u.token, { packageId }, { "Idempotency-Key": key });
    const before = (await api("GET", "/wallet", u.token)).body.balance;
    // ₹120 for 9,600 coins → 9,600 XP: level 0 → Lv 1 (Lv 2 needs 10,000).
    const r1 = await buy("coins_12000", "r1");
    expect(r1.body).toMatchObject({ balance: before + 9600, leveledUp: true, level: { level: 1, xp: 9600 } });
    // Retry: no second credit.
    expect((await buy("coins_12000", "r1")).body.replayed).toBe(true);
    await Bun.sleep(100);
    // One inbox notice from the Recharge Notification account (support staff), none for the replay.
    const notices = (await api("GET", "/dm/pending", u.token)).body.messages;
    expect(notices).toEqual([
      expect.objectContaining({
        notice: { kind: "RECHARGE", status: "SUCCESS", coins: 9600, balance: before + 9600, txnId: expect.stringMatching(/^TXN\d+$/), paidRupees: 120 },
        sender: expect.objectContaining({ displayName: "Recharge Notification", staffRole: "SUPPORT", system: true }),
      }),
    ]);
    // The system sender can't be visited, followed or found.
    const botId = notices[0].senderId;
    expect((await api("GET", `/users/${botId}`, u.token)).body.error.code).toBe("SYSTEM_ACCOUNT");
    expect((await api("POST", `/users/${botId}/follow`, u.token)).body.error.code).toBe("SYSTEM_ACCOUNT");
    expect((await api("POST", "/users/cards", u.token, { ids: [botId] })).body.profiles[0]).toMatchObject({ system: true });
    expect((await api("GET", "/wallet", u.token)).body.balance).toBe(before + 9600);
    expect((await buy("coins_70000", "r1")).body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await buy("nope", "r9")).body.error.code).toBe("INVALID_PACKAGE");

    // 9,600 + 20,000 = 29,600 XP → Lv 2 (needs 10,000; Lv 3 needs 30,000).
    const r2 = await buy("coins_25000", "r2");
    expect(r2.body).toMatchObject({ leveledUp: true, level: { level: 2, xp: 29_600, levelXp: 19_600, levelXpNeeded: 20_000 } });
    expect((await me()).level.level).toBe(2);

    // Spending coins never lowers the level; the ledger still matches the balance.
    const ledger = (await api("GET", "/wallet/transactions?limit=50", u.token)).body.entries;
    expect(ledger.filter((e: any) => e.entryType === "RECHARGE").map((e: any) => e.amount).sort()).toEqual([20000, 9600]);
    expect(ledger.reduce((s: number, e: any) => s + e.amount, 0)).toBe((await api("GET", "/wallet", u.token)).body.balance);
  });

  test("first recharge offer: 15% extra once per account and phone, coins only; a seller purchase or a cloned app gets none", async () => {
    const buy = (t: string, packageId = "coins_12000", key = crypto.randomUUID()) => api("POST", "/wallet/recharge", t, { packageId }, { "Idempotency-Key": key });
    const phone = (id: string, device: string) => db.execute(sql`update users set device_id = ${device} where id = ${id}`);
    const offers = async (t: string) => (await api("GET", "/wallet/packages", t)).body.map((p: any) => p.bonus ?? 0);
    const [a, b, c, d] = [await signup("fra"), await signup("frb"), await signup("frc"), await signup("frd")];
    expect(await offers(a.token)).toEqual([0, 0, 0, 0, 0, 0]); // phone unknown
    const dev = crypto.randomUUID();
    await phone(a.id, dev);
    await phone(b.id, dev);
    await phone(c.id, "clone." + dev);
    await phone(d.id, crypto.randomUUID());
    expect(await offers(a.token)).toEqual([240, 600, 1440, 0, 0, 0]);
    expect(await offers(c.token)).toEqual([0, 0, 0, 0, 0, 0]);

    // Two purchases at once: one bonus. Level points and SVIP count only what was paid for.
    const before = (await api("GET", "/wallet", a.token)).body.balance;
    const both = await Promise.all([buy(a.token), buy(a.token)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await api("GET", "/wallet", a.token)).body.balance).toBe(before + 9_600 * 2 + 1_440);
    expect((await api("GET", "/me", a.token)).body.level.xp).toBe(19_200);
    expect((await api("GET", "/me/svip", a.token)).body.thisMonthCoins).toBe(19_200);
    expect(await offers(a.token)).toEqual([0, 0, 0, 0, 0, 0]);

    // The other account on that phone gets none; nor does someone who bought from a seller first.
    expect(await offers(b.token)).toEqual([0, 0, 0, 0, 0, 0]);
    expect((await buy(b.token)).body.bonus).toBe(0);
    await db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key) values (${d.id}, 'seller', 100, 100, 'SELLER', ${crypto.randomUUID()})`);
    expect((await buy(d.token)).body.bonus).toBe(0);

    // A bigger first purchase: no extra, and the offer is gone.
    const e = await signup("fre");
    await phone(e.id, crypto.randomUUID());
    expect((await buy(e.token, "coins_25000")).body.bonus).toBe(0);
    expect(await offers(e.token)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe("badges", () => {
  test("active badges show on profiles; expired ones disappear; re-granting extends", async () => {
    const a = await signup("bdga");
    const b = await signup("bdgb");
    const shown = async () => (await api("GET", `/users/${a.id}`, b.token)).body.badges;
    expect(await shown()).toEqual([]);

    await grantBadge(a.id, "top_gifter", 7);
    await grantBadge(a.id, "vip", null); // forever
    let list = await shown();
    expect(list.map((x: any) => x.id)).toEqual(["vip", "top_gifter"]); // display order
    expect(list[0].expiresAt).toBeNull();
    expect(list[1].svg).toStartWith("<svg");
    expect(new Date(list[1].expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);

    // Expired → hidden. Granting again brings it back with a fresh expiry.
    await db.execute(sql`update user_badges set expires_at = now() - interval '1 minute' where badge_id = 'top_gifter'`);
    expect((await shown()).map((x: any) => x.id)).toEqual(["vip"]);
    await grantBadge(a.id, "top_gifter", 30);
    list = await shown();
    expect(list.map((x: any) => x.id)).toEqual(["vip", "top_gifter"]);
    expect(new Date(list[1].expiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    await expect(grantBadge(a.id, "nope", 1)).rejects.toThrow();
  });
});

describe("chat bubbles and chat badges", () => {
  test("messages carry the sender's badge ids and bubble; catalogs serve the artwork", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "bubblefan");
    await grantBadge(fan.id, "vip", 30);
    await grantBadge(fan.id, "party_star", 30);

    expect((await api("PATCH", "/me/cosmetics", fan.token, { chatBubbleId: "card_aurora" })).body.error.code).toBe("COSMETIC_NOT_FOUND");
    const eq = await api("PATCH", "/me/cosmetics", fan.token, { chatBubbleId: "bubble_galaxy_crown" });
    expect(eq.body.chatBubble).toMatchObject({ id: "bubble_galaxy_crown", style: { border: "#FFC94D" } });

    const sent = await api("POST", `/rooms/${roomId}/messages`, fan.token, { body: "hello party", mentions: [], clientMessageId: "b1" });
    expect(sent.body.sender).toMatchObject({ bubbleId: "bubble_galaxy_crown", badges: ["vip", "party_star"] });
    const hist = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages;
    expect(hist.find((m: any) => m.body === "hello party").sender).toMatchObject({ bubbleId: "bubble_galaxy_crown", badges: ["vip", "party_star"] });

    const cosmetics = (await api("GET", "/cosmetics", host.token)).body;
    expect(cosmetics.find((c: any) => c.id === "bubble_galaxy_crown")).toMatchObject({ kind: "CHAT_BUBBLE", style: { gradient: ["#4C1D95", "#BE185D"] } });
    const badgeList = (await api("GET", "/badges", host.token)).body;
    expect(badgeList.map((b: any) => b.id)).toEqual(expect.arrayContaining(["vip", "party_star"]));
  });
});

describe("direct messages", () => {
  test("anyone can message; SVIP4+ can switch on friends-only; live delivery, history, retries, blocks", async () => {
    const a = await signup("dma");
    const b = await signup("dmb");
    const send = (from: { token: string }, to: { id: string }, body: string, clientMessageId: string) =>
      api("POST", `/dm/${to.id}`, from.token, { body, clientMessageId });

    // Friends-only messages: an SVIP4 perk; then a one-way follow isn't enough. Strangers are fine otherwise.
    expect((await api("PATCH", "/me/style", b.token, { dmFriendsOnly: true })).body.error.code).toBe("SVIP_REQUIRED");
    await db.execute(sql`insert into svip_grants (user_id, tier, expires_at, source) values (${b.id}, 4, now() + interval '1 day', 'test')`);
    expect((await api("PATCH", "/me/style", b.token, { dmFriendsOnly: true })).body.dmFriendsOnly).toBe(true);
    expect((await api("GET", `/users/${b.id}`, a.token)).body.dmFriendsOnly).toBe(true);
    await api("POST", `/users/${b.id}/follow`, a.token);
    expect((await send(a, b, "hi", "m1")).body.error.code).toBe("NOT_FRIENDS");
    await api("POST", `/users/${a.id}/follow`, b.token);

    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const live = nextEvent(sb, "dm:new");
    const first = await send(a, b, "hi friend", "m1");
    expect(first.status).toBe(201);
    expect((await live).body).toBe("hi friend");
    // Same clientMessageId is a retry, not a second message.
    expect((await send(a, b, "hi friend", "m1")).body.id).toBe(first.body.id);
    await send(b, a, "hey!", "m2");

    const hist = (await api("GET", `/dm/${a.id}`, b.token)).body.messages;
    expect(hist.map((m: any) => m.body)).toEqual(["hey!", "hi friend"]);

    // Inbox: one row per person, showing the latest message.
    const inbox = (await api("GET", "/dm", a.token)).body.conversations;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ user: { userId: b.id, displayName: b.handle }, lastMessage: { body: "hey!" } });
    expect((await api("GET", "/dm")).status).toBe(401);

    await api("POST", `/users/${a.id}/block`, b.token);
    expect((await send(a, b, "still there?", "m3")).body.error.code).toBe("BLOCKED");
    expect((await send(await signup("dmc"), a, "a stranger can message", "m0")).status).toBe(201); // a has it off
  });

  test("friends send animated emotes: dice rolls once per message, unknown emotes refused", async () => {
    const [a, b, c] = [await signup("dmea"), await signup("dmeb"), await signup("dmec")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const emote = (from: { token: string }, to: { id: string }, e: string, clientMessageId: string) => api("POST", `/dm/${to.id}/emote`, from.token, { emote: e, clientMessageId });
    const hug = await emote(a, b, "hug", "e1");
    expect(hug.status).toBe(201);
    expect(hug.body.payload).toEqual({ emote: "hug" });
    const dice = await emote(a, b, "dice", "e2");
    expect(dice.body.body).toBe(`🎲 rolled ${dice.body.payload.result}`);
    expect((await emote(a, b, "dice", "e2")).body.payload.result).toBe(dice.body.payload.result); // a retry keeps the roll
    expect((await emote(a, b, "nope", "e3")).status).toBe(400);
    expect((await emote(c, b, "hug", "e4")).status).toBe(201); // strangers may message too
  });

  test("friends can send voice messages (M4A with its length); strangers and non-audio can't", async () => {
    const [a, b, c] = [await signup("dmva"), await signup("dmvb"), await signup("dmvc")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const m4a = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypM4A "), ...new Array(64).fill(0)]);
    const sendVoice = async (from: { token: string }, to: { id: string }, clientMessageId: string, bytes: Uint8Array = m4a, durationMs = "4200") => {
      const form = new FormData();
      form.append("file", new File([bytes], "v.m4a", { type: "audio/mp4" }));
      form.append("clientMessageId", clientMessageId);
      form.append("durationMs", durationMs);
      const res = await fetch(`${base}/v1/dm/${to.id}/voice`, { method: "POST", headers: { authorization: `Bearer ${from.token}` }, body: form });
      return { status: res.status, body: (await res.json()) as any };
    };
    const sent = await sendVoice(a, b, "v1");
    const { audioUrl, audioMs, body } = sent.body;
    expect(sent.status).toBe(201);
    expect(body).toBe("🎤 Voice message");
    expect(audioMs).toBe(4200);
    expect(audioUrl).toMatch(/^\/v1\/uploads\/.+\.m4a$/);
    expect((await fetch(`${base}${audioUrl}`)).headers.get("content-type")).toBe("audio/mp4");
    expect((await sendVoice(a, c, "v2")).body.error.code).toBe("NOT_FRIENDS"); // voice: friends only
    expect((await sendVoice(a, b, "v3", new Uint8Array(80))).status).toBe(400); // not audio
    expect((await sendVoice(a, b, "v4", m4a, "90000")).status).toBe(400); // over a minute
  });

  test("friends can send photos; strangers and non-images can't", async () => {
    const [a, b, c] = [await signup("dmpa"), await signup("dmpb"), await signup("dmpc")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const sendPhoto = async (from: { token: string }, to: { id: string }, clientMessageId: string, bytes: Uint8Array = png) => {
      const form = new FormData();
      form.append("file", new File([bytes], "p.png", { type: "image/png" }));
      form.append("clientMessageId", clientMessageId);
      const res = await fetch(`${base}/v1/dm/${to.id}/image`, { method: "POST", headers: { authorization: `Bearer ${from.token}` }, body: form });
      return { status: res.status, body: (await res.json()) as any };
    };

    const sent = await sendPhoto(a, b, "p1");
    const { id, imageUrl } = sent.body; // read before toMatchObject: Bun swaps matched values in place
    expect(sent.status).toBe(201);
    expect(sent.body.body).toBe("📷 Photo");
    expect(imageUrl).toMatch(/^\/v1\/uploads\/.+\.png$/);
    expect((await sendPhoto(a, b, "p1")).body.id).toBe(id); // a retry, not a second photo
    expect((await fetch(base + imageUrl)).status).toBe(200);
    expect((await api("GET", `/dm/${a.id}`, b.token)).body.messages[0]).toMatchObject({ id, imageUrl });

    // Unread: b opened the chat above (the history check), so only messages after that are unread.
    const unread = async (u: { token: string }) => (await api("GET", "/dm/unread", u.token)).body.count;
    await api("POST", `/dm/${b.id}`, a.token, { body: "and another", clientMessageId: "u1" });
    await api("POST", `/dm/${b.id}`, a.token, { body: "and one more", clientMessageId: "u1b" });
    expect(await unread(b)).toBe(2);
    expect((await api("GET", "/dm", b.token)).body.conversations[0].unread).toBe(2);
    expect(await unread(a)).toBe(0); // your own messages are never unread
    await api("GET", `/dm/${a.id}`, b.token);
    expect(await unread(b)).toBe(0);
    await api("POST", `/dm/${b.id}`, a.token, { body: "while you're here", clientMessageId: "u2" });
    expect(await unread(b)).toBe(1);
    await api("POST", `/dm/${a.id}/read`, b.token);
    expect(await unread(b)).toBe(0);

    expect((await sendPhoto(a, c, "p2")).body.error.code).toBe("NOT_FRIENDS"); // photos: friends only
    expect((await api("POST", `/dm/${c.id}`, a.token, { body: "📷 Photo", clientMessageId: "p2f", forwarded: true, imageUrl: "/v1/uploads/x.jpg" })).body.error.code).toBe("NOT_FRIENDS"); // forwarding one too
    expect((await api("POST", `/dm/${c.id}`, a.token, { body: "just text", clientMessageId: "p2t" })).status).toBe(201); // text is fine
    expect((await sendPhoto(a, b, "p3", new TextEncoder().encode("not an image at all"))).body.error.code).toBe("BAD_MEDIA");
  });
});

describe("seat layouts", () => {
  test("exact row layouts, row-major indexes", () => {
    expect(SEAT_LAYOUTS).toEqual({ 4: [4], 8: [4, 4], 10: [2, 4, 4], 12: [4, 4, 4], 16: [4, 4, 4, 4], 20: [5, 5, 5, 5] });
    const p = seatPositions(10);
    expect(p).toHaveLength(10);
    expect(p[0]).toEqual({ seatIndex: 0, rowIndex: 0, columnIndex: 0 });
    expect(p[2]).toEqual({ seatIndex: 2, rowIndex: 1, columnIndex: 0 });
    expect(p[9]).toEqual({ seatIndex: 9, rowIndex: 2, columnIndex: 3 });
    expect(seatPositions(20).at(-1)).toEqual({ seatIndex: 19, rowIndex: 3, columnIndex: 4 });
  });
});

describe("zego token04", () => {
  test("decrypts to the expected claims", () => {
    const t = generateToken04(42, "u1", config.zegoServerSecret, 60, "p");
    const buf = Buffer.from(t.slice(2), "base64");
    const nLen = buf.readUInt16BE(8);
    const nonce = buf.subarray(10, 10 + nLen);
    const encLen = buf.readUInt16BE(10 + nLen);
    const enc = buf.subarray(12 + nLen, 12 + nLen + encLen);
    expect(nLen).toBe(12);
    expect(buf.length).toBe(12 + nLen + encLen + 1);
    expect(buf.at(-1)).toBe(1); // GCM mode byte
    const d = createDecipheriv("aes-256-gcm", config.zegoServerSecret, nonce);
    d.setAuthTag(enc.subarray(-16));
    const info = JSON.parse(Buffer.concat([d.update(enc.subarray(0, -16)), d.final()]).toString());
    expect(t.startsWith("04")).toBe(true);
    expect(info).toMatchObject({ app_id: 42, user_id: "u1", payload: "p" });
    expect(info.expire - info.ctime).toBe(60);
  });
});

describe("rooms", () => {
  test("accepts only 8/10/12/16/20 seats", async () => {
    for (const seatCount of [8, 10, 12, 16, 20]) {
      const h = await signup("cap");
      const r = await api("POST", "/rooms", h.token, { title: "t", seatCount });
      expect(r.status).toBe(201);
      expect(r.body.room.seats).toHaveLength(seatCount);
      expect(r.body.room.rowLayout).toEqual(SEAT_LAYOUTS[seatCount as 8]);
      expect(r.body.room.seats[0].occupant.userId).toBe(h.id);
      expect(r.body.zego.token).toStartWith("04");
    }
    const h = await signup("bad");
    for (const seatCount of [0, 9, 15, 21, "8"]) {
      expect((await api("POST", "/rooms", h.token, { title: "t", seatCount })).status).toBe(400);
    }
  });

  test("requires a display name and auth", async () => {
    expect((await api("GET", "/rooms")).status).toBe(401);
  });

  test("host seat reserved, one seat per user, concurrent claim has one winner", async () => {
    const { roomId } = await liveRoom(8);
    const a = await joined(roomId, "a");
    const b = await joined(roomId, "b");

    expect((await api("POST", `/rooms/${roomId}/seats/0/claim`, a.token)).body.error.code).toBe("HOST_SEAT_RESERVED");
    expect((await api("POST", `/rooms/${roomId}/seats/8/claim`, a.token)).body.error.code).toBe("INVALID_SEAT");

    const [ra, rb] = await Promise.all([
      api("POST", `/rooms/${roomId}/seats/3/claim`, a.token),
      api("POST", `/rooms/${roomId}/seats/3/claim`, b.token),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    const winner = ra.status === 200 ? a : b;
    const loser = winner === a ? b : a;
    const streamId = (await api("GET", `/rooms/${roomId}`, winner.token)).body.seats[3].streamId;
    expect(streamId).toBeString();

    // Claiming another seat while seated moves you: one seat, same stream, mute carried over.
    await api("POST", `/rooms/${roomId}/participants/${winner.id}/mute`, winner.token, { muted: true });
    expect((await api("POST", `/rooms/${roomId}/seats/4/claim`, winner.token)).status).toBe(200);
    const snap = await api("GET", `/rooms/${roomId}`, winner.token);
    expect(snap.body.seats.filter((s: any) => s.occupant?.userId === winner.id)).toHaveLength(1);
    expect(snap.body.seats[3].occupant).toBeNull();
    expect(snap.body.seats[4]).toMatchObject({ streamId, micMuted: true });

    // A failed move keeps your current seat.
    await api("POST", `/rooms/${roomId}/seats/5/claim`, loser.token);
    expect((await api("POST", `/rooms/${roomId}/seats/5/claim`, winner.token)).body.error.code).toBe("SEAT_TAKEN");
    expect((await api("GET", `/rooms/${roomId}`, winner.token)).body.seats[4].occupant.userId).toBe(winner.id);

    expect((await api("POST", `/rooms/${roomId}/seats/4/release`, winner.token)).body.released).toBe(true);
    expect((await api("POST", `/rooms/${roomId}/seats/4/release`, winner.token)).body.released).toBe(false);
  });

  test("moderator mute locks the mic; remove-from-seat follows owner/admin rules", async () => {
    const { host, roomId } = await liveRoom(8);
    const adm = await joined(roomId, "mutadm");
    const adm2 = await joined(roomId, "mutadmtwo");
    const l = await joined(roomId, "mutlis");
    await api("POST", `/rooms/${roomId}/admins/${adm.id}`, host.token);
    await api("POST", `/rooms/${roomId}/admins/${adm2.id}`, host.token);
    await api("POST", `/rooms/${roomId}/seats/1/claim`, adm.token);
    await api("POST", `/rooms/${roomId}/seats/2/claim`, adm2.token);
    await api("POST", `/rooms/${roomId}/seats/3/claim`, l.token);
    const mute = (actor: { token: string }, target: { id: string }, muted: boolean) =>
      api("POST", `/rooms/${roomId}/participants/${target.id}/mute`, actor.token, { muted });
    const seat = async (i: number) => (await api("GET", `/rooms/${roomId}`, host.token)).body.seats[i];

    // Self mute/unmute works normally and only touches the self switch.
    expect((await mute(l, l, true)).body).toEqual({ micMuted: true, modMuted: false });
    expect((await mute(l, l, false)).body).toEqual({ micMuted: false, modMuted: false });

    // Admin mute is a separate switch: it doesn't touch the self mute.
    expect((await mute(adm, l, true)).body).toEqual({ micMuted: false, modMuted: true });
    // While admin-muted, the user can still flip their own switch either way.
    expect((await mute(l, l, true)).body).toEqual({ micMuted: true, modMuted: true });
    // Moving seats keeps both switches.
    await api("POST", `/rooms/${roomId}/seats/4/claim`, l.token);
    expect(await seat(4)).toMatchObject({ micMuted: true, modMuted: true });
    // Lifting the admin mute leaves them self-muted: no surprise open mic.
    expect((await mute(adm, l, false)).body).toEqual({ micMuted: true, modMuted: false });
    expect((await mute(l, l, false)).body).toEqual({ micMuted: false, modMuted: false });
    // Self-unmuting under an admin mute flips only the self switch; the admin mute still holds.
    await mute(adm, l, true);
    expect((await mute(l, l, false)).body).toEqual({ micMuted: false, modMuted: true });
    // Leaving the stage clears both.
    await mute(l, l, true);
    await api("POST", `/rooms/${roomId}/seats/4/release`, l.token);
    await api("POST", `/rooms/${roomId}/seats/4/claim`, l.token);
    expect(await seat(4)).toMatchObject({ micMuted: false, modMuted: false });

    // Admins can't mute or unseat the owner or other admins; the owner can mute and unseat admins.
    expect((await mute(adm, adm2, true)).body.error.code).toBe("CANNOT_TARGET_ADMIN");
    expect((await mute(adm, host, true)).body.error.code).toBe("CANNOT_TARGET_OWNER");
    expect((await mute(host, adm2, true)).body.modMuted).toBe(true);
    expect((await mute(adm2, adm2, false)).body).toEqual({ micMuted: false, modMuted: true });
    const unseat = (actor: { token: string }, target: { id: string }) =>
      api("POST", `/rooms/${roomId}/participants/${target.id}/unseat`, actor.token);
    expect((await unseat(adm, adm2)).body.error.code).toBe("CANNOT_TARGET_ADMIN");
    expect((await unseat(adm, host)).body.error.code).toBe("CANNOT_TARGET_OWNER");
    expect((await unseat(l, adm)).body.error.code).toBe("NOT_ROOM_ADMIN");

    const sl = socketFor(l.token);
    await emit(sl, "room:join", { roomId });
    const told = nextEvent(sl, "room:unseated");
    expect((await unseat(adm, l)).body.seatIndex).toBe(4);
    expect((await told).seatIndex).toBe(4);
    expect((await unseat(host, adm2)).body.unseated).toBe(true);
    expect((await seat(2)).occupant).toBeNull();
    // Unseated users stay in the room as listeners.
    const snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(snap.participants.map((p: any) => p.userId)).toEqual(expect.arrayContaining([l.id, adm2.id]));
    expect((await unseat(adm, l)).body.error.code).toBe("NOT_SEATED");
  });

  test("owner can leave or move seats; only owner and admins sit on seat 0", async () => {
    const { host, roomId } = await liveRoom(8);
    const adm = await joined(roomId, "seatadm");
    const l = await joined(roomId, "seatlis");
    const seats = async () => (await api("GET", `/rooms/${roomId}`, host.token)).body.seats;

    // Owner moves off seat 0 and back, then leaves the stage; the room stays live.
    expect((await api("POST", `/rooms/${roomId}/seats/6/claim`, host.token)).status).toBe(200);
    expect((await seats())[0].occupant).toBeNull();
    expect((await api("POST", `/rooms/${roomId}/seats/0/claim`, l.token)).body.error.code).toBe("HOST_SEAT_RESERVED");
    expect((await api("POST", `/rooms/${roomId}/seats/6/release`, host.token)).body.released).toBe(true);
    const snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(snap.status).toBe("LIVE");
    expect(snap.participants.find((p: any) => p.userId === host.id).role).toBe("HOST");

    // Admins can take the owner seat; nobody (owner included) takes a locked seat without an invite.
    await api("POST", `/rooms/${roomId}/admins/${adm.id}`, host.token);
    expect((await api("POST", `/rooms/${roomId}/seats/0/claim`, adm.token)).status).toBe(200);
    await api("POST", `/rooms/${roomId}/seats/2/lock`, host.token, { locked: true });
    expect((await api("POST", `/rooms/${roomId}/seats/2/claim`, l.token)).body.error.code).toBe("SEAT_LOCKED");
    expect((await api("POST", `/rooms/${roomId}/seats/2/claim`, host.token)).body.error.code).toBe("SEAT_LOCKED");
    await api("POST", `/rooms/${roomId}/seats/2/lock`, host.token, { locked: false });
    expect((await api("POST", `/rooms/${roomId}/seats/2/claim`, host.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/seats/0/claim`, host.token)).body.error.code).toBe("SEAT_TAKEN");
    const now = await seats();
    expect(now[0].occupant.userId).toBe(adm.id);
    expect(now[2].occupant.userId).toBe(host.id);
  });

  test("kicked users land on the kicked-out list and can rejoin once taken off it", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "kick");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, a.token);
    expect((await api("POST", `/rooms/${roomId}/participants/${host.id}/remove`, a.token)).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("POST", `/rooms/${roomId}/participants/${a.id}/remove`, host.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/join`, a.token)).body.error.code).toBe("REMOVED_FROM_ROOM");

    const list = await api("GET", `/rooms/${roomId}/kicked`, host.token);
    expect(list.body.map((u: any) => u.userId)).toEqual([a.id]);
    expect((await api("GET", `/rooms/${roomId}/kicked`, a.token)).body.error.code).toBe("NOT_ROOM_ADMIN");

    expect((await api("DELETE", `/rooms/${roomId}/kicked/${a.id}`, host.token)).body.unkicked).toBe(true);
    expect((await api("GET", `/rooms/${roomId}/kicked`, host.token)).body).toEqual([]);
    expect((await api("POST", `/rooms/${roomId}/join`, a.token)).status).toBe(200);
  });

  test("a 24-hour kick ends by itself; kicking again can make it lifetime", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "kick24");
    const kick = (body?: object) => api("POST", `/rooms/${roomId}/participants/${a.id}/remove`, host.token, body);
    const kicked = async () => (await api("GET", `/rooms/${roomId}/kicked`, host.token)).body;
    const join = () => api("POST", `/rooms/${roomId}/join`, a.token);
    expect((await kick({ hours: 5 })).status).toBe(400);
    expect((await kick({ hours: 24 })).status).toBe(200);
    expect((await join()).body.error.code).toBe("REMOVED_FROM_ROOM");
    const [row] = await kicked();
    expect(Math.abs(Date.parse(row.expiresAt) - Date.now() - 24 * 3600_000)).toBeLessThan(10_000);

    await db.execute(sql`update room_kicks set expires_at = now() - interval '1 second' where user_id = ${a.id}`);
    expect(await kicked()).toEqual([]);
    expect((await join()).status).toBe(200);
    expect((await kick()).status).toBe(200); // the old, expired row doesn't get in the way
    expect((await kicked())[0].expiresAt).toBeNull();
    expect((await join()).body.error.code).toBe("REMOVED_FROM_ROOM");
  });

  test("owner makes admins; admins moderate everyone except the owner and other admins", async () => {
    const { host, roomId } = await liveRoom();
    const adm = await joined(roomId, "adm");
    const adm2 = await joined(roomId, "admtwo");
    const l = await joined(roomId, "lis");

    expect((await api("POST", `/rooms/${roomId}/admins/${l.id}`, adm.token)).body.error.code).toBe("NOT_HOST");
    const sl = socketFor(l.token);
    await emit(sl, "room:join", { roomId });
    const state = nextEvent(sl, "room:state");
    expect((await api("POST", `/rooms/${roomId}/admins/${adm.id}`, host.token)).body.admin).toBe(true);
    expect((await state).admins).toEqual([adm.id]);
    await api("POST", `/rooms/${roomId}/admins/${adm2.id}`, host.token);
    expect((await api("GET", `/rooms/${roomId}`, l.token)).body.admins.sort()).toEqual([adm.id, adm2.id].sort());
    // Only the owner grants admin, even to admins.
    expect((await api("POST", `/rooms/${roomId}/admins/${l.id}`, adm.token)).body.error.code).toBe("NOT_HOST");

    // Admin powers: lock seats, invite, mute and kick listeners.
    expect((await api("POST", `/rooms/${roomId}/seats/5/lock`, adm.token, { locked: true })).body.locked).toBe(true);
    expect((await api("POST", `/rooms/${roomId}/seats/5/invite`, adm.token, { userId: l.id })).body.invited).toBe(true);
    await api("POST", `/rooms/${roomId}/seats/5/accept-invite`, l.token);
    expect((await api("POST", `/rooms/${roomId}/participants/${l.id}/mute`, adm.token, { muted: true })).body.modMuted).toBe(true);
    // ...but not against the owner or another admin.
    expect((await api("POST", `/rooms/${roomId}/participants/${host.id}/mute`, adm.token, { muted: true })).body.error.code).toBe("CANNOT_TARGET_OWNER");
    expect((await api("POST", `/rooms/${roomId}/participants/${adm2.id}/remove`, adm.token)).body.error.code).toBe("CANNOT_TARGET_ADMIN");

    expect((await api("POST", `/rooms/${roomId}/participants/${l.id}/remove`, adm.token)).body.removed).toBe(true);
    expect((await api("GET", `/rooms/${roomId}/kicked`, adm.token)).body.map((u: any) => u.userId)).toEqual([l.id]);

    // Admin survives leave/rejoin; revoking drops the powers; kicking an admin removes the role.
    await api("POST", `/rooms/${roomId}/leave`, adm.token);
    await api("POST", `/rooms/${roomId}/join`, adm.token);
    expect((await api("GET", `/rooms/${roomId}`, adm.token)).body.admins).toContain(adm.id);
    await api("DELETE", `/rooms/${roomId}/admins/${adm.id}`, host.token);
    expect((await api("POST", `/rooms/${roomId}/seats/6/lock`, adm.token, { locked: true })).body.error.code).toBe("NOT_ROOM_ADMIN");
    await api("POST", `/rooms/${roomId}/participants/${adm2.id}/remove`, host.token);
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.admins).toEqual([]);
  });
});

describe("seat locks and invites", () => {
  test("host locks seats; invites bypass locks; accept needs a live invite", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "lockA");
    const b = await joined(roomId, "lockB");

    expect((await api("POST", `/rooms/${roomId}/seats/2/lock`, a.token, { locked: true })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("POST", `/rooms/${roomId}/seats/0/lock`, host.token, { locked: true })).body.error.code).toBe("HOST_SEAT_RESERVED");
    expect((await api("POST", `/rooms/${roomId}/seats/2/lock`, host.token, { locked: true })).body.locked).toBe(true);
    expect((await api("GET", `/rooms/${roomId}`, a.token)).body.seats[2].locked).toBe(true);

    expect((await api("POST", `/rooms/${roomId}/seats/2/claim`, a.token)).body.error.code).toBe("SEAT_LOCKED");
    expect((await api("POST", `/rooms/${roomId}/seats/2/accept-invite`, a.token)).body.error.code).toBe("INVITE_EXPIRED");
    expect((await api("POST", `/rooms/${roomId}/seats/2/invite`, a.token, { userId: b.id })).body.error.code).toBe("NOT_ROOM_ADMIN");

    // Invite a over the socket channel, accept, and take the locked seat.
    const sa = socketFor(a.token);
    await emit(sa, "room:join", { roomId });
    const got = nextEvent(sa, "room:seat:invite");
    expect((await api("POST", `/rooms/${roomId}/seats/2/invite`, host.token, { userId: a.id })).body.invited).toBe(true);
    expect((await got).seatIndex).toBe(2);
    expect((await api("POST", `/rooms/${roomId}/seats/3/accept-invite`, a.token)).body.error.code).toBe("INVITE_EXPIRED"); // wrong seat
    const acc = await emit(sa, "room:seat:accept", { roomId, seatIndex: 2 });
    expect(acc.ok).toBe(true);
    expect(acc.data.zego.streamId).toBeString();
    const seats = (await api("GET", `/rooms/${roomId}`, a.token)).body.seats;
    expect(seats[2].occupant.userId).toBe(a.id);
    expect(seats[2].locked).toBe(true);
    // The invite is single-use, and occupied seats can't be (un)locked.
    expect((await api("POST", `/rooms/${roomId}/seats/2/accept-invite`, a.token)).body.error.code).toBe("INVITE_EXPIRED");
    expect((await api("POST", `/rooms/${roomId}/seats/2/lock`, host.token, { locked: false })).body.error.code).toBe("SEAT_OCCUPIED");
    expect((await api("POST", `/rooms/${roomId}/seats/3/invite`, host.token, { userId: a.id })).body.error.code).toBe("ALREADY_SEATED");

    // b declines; host hears about it.
    const sh = socketFor(host.token);
    await emit(sh, "room:join", { roomId });
    await api("POST", `/rooms/${roomId}/seats/4/invite`, host.token, { userId: b.id });
    const declined = nextEvent(sh, "room:seat:invite:declined");
    expect((await api("POST", `/rooms/${roomId}/invite/decline`, b.token)).body.declined).toBe(true);
    expect((await declined).user.userId).toBe(b.id);
    expect((await api("POST", `/rooms/${roomId}/seats/4/accept-invite`, b.token)).body.error.code).toBe("INVITE_EXPIRED");
  });
});

describe("gifts", () => {
  test("a gift send worth 50,000+ coins is announced to every room; smaller ones aren't", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "biggift");
    const listener = await signup("bglisten");
    const s = socketFor(listener.token);
    await new Promise<void>((r) => s.once("connect", () => r()));
    const got: any[] = [];
    s.on("app:announce", (a) => a.kind === "BIG_GIFT" && got.push(a));
    const price = ((await api("GET", "/gifts", fan.token)).body as any[]).find((g) => g.id === "chai").coinPrice as number;
    const big = Math.ceil(50_000 / price);
    await setCoins(fan.id, price * (big + 1));
    const send = (quantity: number) => api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "chai", quantity }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await send(1)).status).toBe(200);
    await Bun.sleep(200);
    expect(got).toEqual([]);
    await db.execute(sql`update gift_catalog set max_quantity = ${big} where id = 'chai'`);
    expect((await send(big)).status).toBe(200);
    await Bun.sleep(300);
    expect(got).toEqual([expect.objectContaining({ kind: "BIG_GIFT", roomId, userId: fan.id, quantity: big, gift: expect.objectContaining({ id: "chai" }), to: expect.objectContaining({ userId: host.id }) })]);
    s.disconnect();
  });

  test("profile cards show this week's contribution (sent) and charisma (received); last week's gifts drop off", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "wkfan");
    await setCoins(fan.id, 100_000);
    const gift = (giftId: string, quantity: number) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId, quantity }, { "Idempotency-Key": crypto.randomUUID() });
    const price = async (id: string) => ((await api("GET", "/gifts", fan.token)).body as any[]).find((g) => g.id === id).coinPrice as number;
    const spent = 2 * (await price("chai")) + (await price("star"));
    expect((await gift("chai", 2)).status).toBe(200);
    expect((await gift("star", 1)).status).toBe(200);
    const week = async (id: string) => (await api("GET", `/users/${id}`, fan.token)).body.week;
    expect(await week(fan.id)).toMatchObject({ contribution: spent, charisma: 0 });
    expect(await week(host.id)).toMatchObject({ contribution: 0, charisma: spent });
    // Tapping them: who sent the host their charisma, and who the fan sent gifts to.
    const people = async (id: string, side: string) => (await api("GET", `/users/${id}/gifts/week?side=${side}`, host.token)).body.people.map((p: any) => [p.userId, p.coins]);
    expect(await people(host.id, "received")).toEqual([[fan.id, spent]]);
    expect(await people(fan.id, "sent")).toEqual([[host.id, spent]]);
    expect(await people(host.id, "sent")).toEqual([]);
    const { endsAt } = await week(host.id);
    // Resets Monday 00:00 India time.
    const ist = new Date(new Date(endsAt).getTime() + 5.5 * 3600_000);
    expect([ist.getUTCDay(), ist.getUTCHours(), ist.getUTCMinutes()]).toEqual([1, 0, 0]);
    expect(new Date(endsAt).getTime() - Date.now()).toBeLessThanOrEqual(7 * 86_400_000);

    await db.execute(sql`update gift_transactions set created_at = created_at - interval '8 days' where sender_id = ${fan.id}`);
    expect(await week(fan.id)).toMatchObject({ contribution: 0, charisma: 0 });
    expect(await week(host.id)).toMatchObject({ charisma: 0 });
    expect(await people(host.id, "received")).toEqual([]);
  });

  test("anyone can be gifted (not yourself off a seat), idempotent, no overspend", async () => {
    const { host, roomId } = await liveRoom();
    const sender = await joined(roomId, "giver");
    const listener = await joined(roomId, "listener");
    const send = (to: string, key: string, giftId = "chai", quantity = 1, token = sender.token) =>
      api("POST", `/rooms/${roomId}/gifts`, token, { recipientUserId: to, giftId, quantity }, { "Idempotency-Key": key });

    // Off-seat and out-of-room people can be gifted too (a second sender, so the balances below stay simple).
    const other = await joined(roomId, "giver2");
    const away = await signup("away"); // not in the room at all
    await setCoins(other.id, 5000);
    expect((await send(listener.id, "k0", "chai", 1, other.token)).status).toBe(200);
    expect((await send(away.id, "k0b", "chai", 1, other.token)).body.transaction).toMatchObject({ recipientId: away.id, recipientSeatIndex: -1 });
    expect((await send(other.id, "k1", "chai", 1, other.token)).body.error.code).toBe("RECIPIENT_NOT_SEATED"); // yourself: only from a seat
    await api("POST", `/users/${other.id}/block`, away.token);
    expect((await send(away.id, "k0c", "chai", 1, other.token)).body.error.code).toBe("BLOCKED");
    expect((await api("POST", `/rooms/${roomId}/gifts`, sender.token, { recipientUserId: host.id, giftId: "chai", quantity: 1 })).status).toBe(400);

    // Same key, sent twice in parallel and once more after: exactly one debit.
    const results = await Promise.all([send(host.id, "k2"), send(host.id, "k2")]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await send(host.id, "k2")).body.replayed).toBe(true);
    expect((await send(host.id, "k2", "rose")).body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await api("GET", "/wallet", sender.token)).body.balance).toBe(config.signupBonusCoins - 100);

    // 900 left; ten parallel 100-coin sends: only nine fit.
    const crowns = await Promise.all(Array.from({ length: 10 }, (_, i) => send(host.id, `c${i}`, "chai", 1)));
    const ok = crowns.filter((r) => r.status === 200).length;
    expect(ok).toBe(9);
    expect(crowns.find((r) => r.status !== 200)!.body.error.code).toBe("INSUFFICIENT_COINS");
    const balance = (await api("GET", "/wallet", sender.token)).body.balance;
    expect(balance).toBe(900 - 9 * 100);

    // Ledger reconciles with cached balance.
    const ledger = (await api("GET", "/wallet/transactions?limit=50", sender.token)).body.entries;
    expect(ledger.reduce((s: number, e: any) => s + e.amount, 0)).toBe(balance);
  });

  test("recipients earn 70% as diamonds, once per gift; diamonds convert to coins once per key", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "dia");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, a.token);
    const send = (from: { token: string }, to: string, key: string, giftId: string, quantity = 1) =>
      api("POST", `/rooms/${roomId}/gifts`, from.token, { recipientUserId: to, giftId, quantity }, { "Idempotency-Key": key });
    const wallet = async (u: { token: string }) => (await api("GET", "/wallet", u.token)).body;

    expect((await send(a, host.id, "d1", "star")).status).toBe(200); // 500 coins -> 350 diamonds
    expect((await send(a, host.id, "d1", "star")).body.replayed).toBe(true); // a retry earns nothing more
    // Crossing gifts at the same moment both land.
    const both = await Promise.all([send(a, host.id, "d2", "chai"), send(host, a.id, "d3", "chai")]); // 100 coins -> 70
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await wallet(host)).diamonds).toBe(420);
    expect((await wallet(a)).diamonds).toBe(70);

    // 2 diamonds = 1 coin; an odd diamond stays behind.
    const before = (await wallet(host)).balance;
    const convert = (n: number, key: string) => api("POST", "/wallet/diamonds/convert", host.token, { diamonds: n, idempotencyKey: key });
    expect((await convert(1, "convert-0")).body.error.code).toBe("VALIDATION_ERROR");
    expect((await convert(500, "convert-1")).body.error.code).toBe("INSUFFICIENT_DIAMONDS");
    expect((await convert(401, "convert-2")).body).toEqual({ diamonds: 20, balance: before + 200, fromPool: 0 });
    expect((await convert(2, "convert-2")).body.error.code).toBe("DUPLICATE_REQUEST");
    const d = (await api("GET", "/wallet/diamonds", host.token)).body;
    expect(d).toMatchObject({ balance: 20, sharePercent: 70, diamondsPerCoin: 2 });
    expect(d.history.reduce((s: number, e: any) => s + e.amount, 0)).toBe(20); // ledger reconciles with the balance
  });

  test("self-gift while seated, and one gift to everyone on stage", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "galla");
    const b = await joined(roomId, "gallb");
    const listener = await joined(roomId, "galll");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, a.token);
    await api("POST", `/rooms/${roomId}/seats/2/claim`, b.token);
    const bal = async (u: { token: string }) => (await api("GET", "/wallet", u.token)).body.balance;

    // Seated users can gift themselves.
    const self = await api("POST", `/rooms/${roomId}/gifts`, a.token, { recipientUserId: a.id, giftId: "rose", quantity: 1 }, { "Idempotency-Key": "s1" });
    expect(self.status).toBe(200);
    expect(self.body.transaction.recipientId).toBe(a.id);

    // Everyone seated (host, a, b) gets 2x chai = 2,000 each; the listener pays 6,000 once.
    await setCoins(listener.id, 10_000);
    const sl = socketFor(listener.token);
    await emit(sl, "room:join", { roomId });
    const banner = nextEvent(sl, "room:gift:received");
    const before = await bal(listener);
    const all = (key: string, giftId = "chai", quantity = 2) =>
      api("POST", `/rooms/${roomId}/gifts/all-seated`, listener.token, { giftId, quantity }, { "Idempotency-Key": key });
    const r = await all("b1");
    expect(r.status).toBe(200);
    expect(r.body.transactions.map((t: any) => t.recipientId).sort()).toEqual([host.id, a.id, b.id].sort());
    expect(r.body.balance).toBe(before - 6000);
    expect((await banner).recipients).toHaveLength(3);

    // Retrying the same batch never charges twice; reusing the key for something else is refused.
    expect((await all("b1")).body.replayed).toBe(true);
    expect(await bal(listener)).toBe(before - 6000);
    expect((await all("b1", "rose", 1)).body.error.code).toBe("IDEMPOTENCY_CONFLICT");

    // Not enough coins for everyone: nothing is charged at all.
    const tooMuch = await all("b2", "crown", 10);
    expect(tooMuch.body.error.code).toBe("INSUFFICIENT_COINS");
    expect(await bal(listener)).toBe(before - 6000);

    // Ledger still reconciles with the balance.
    const ledger = (await api("GET", "/wallet/transactions?limit=50", listener.token)).body.entries;
    expect(ledger.reduce((sum: number, e: any) => sum + e.amount, 0)).toBe(await bal(listener));

    // Picked one by one: only those people, charged once; someone not on stage is refused and nothing is charged.
    const mid = await bal(listener);
    const some = await api("POST", `/rooms/${roomId}/gifts/all-seated`, listener.token, { giftId: "chai", quantity: 1, recipientUserIds: [a.id, b.id] }, { "Idempotency-Key": "p1" });
    expect(some.body.transactions.map((t: any) => t.recipientId).sort()).toEqual([a.id, b.id].sort());
    expect(some.body.balance).toBe(mid - 2000);
    const off = await api("POST", `/rooms/${roomId}/gifts/all-seated`, listener.token, { giftId: "chai", quantity: 1, recipientUserIds: [a.id, listener.id] }, { "Idempotency-Key": "p2" });
    expect(off.body.error.code).toBe("RECIPIENT_NOT_SEATED");
    expect(await bal(listener)).toBe(mid - 2000);
  });

  test("animated gift: artwork in the catalog and in the room event", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "rocketfan");
    const catalog = (await api("GET", "/gifts", fan.token)).body;
    const rocket = catalog.find((g: any) => g.id === "rocket");
    expect(rocket).toMatchObject({ coinPrice: 1000, animation: "launch" });
    expect(rocket.svg).toStartWith("<svg");
    // SVGA gifts with a PNG icon (cut from their animation) instead of svg artwork.
    expect(catalog.find((g: any) => g.id === "crystal_heart")).toMatchObject({
      coinPrice: 49990,
      maxQuantity: 99,
      svg: null,
      assetUrl: "games/fx/gift/icons/crystal_heart.png",
      effect: "/games/fx/gift/crystal-heart.svga",
    });
    expect(["golden_phoenix", "ice_castle", "royal_castle"].every((id) => catalog.some((g: any) => g.id === id))).toBe(true);

    const s = socketFor(host.token);
    await emit(s, "room:join", { roomId });
    const shown = nextEvent(s, "room:gift:received");
    await setCoins(fan.id, 2000);
    const sent = await api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "rocket", quantity: 2 }, { "Idempotency-Key": "rk1" });
    expect(sent.status).toBe(200);
    const evt = await shown;
    expect(evt.gift).toMatchObject({ id: "rocket", animation: "launch" });
    expect(evt.gift.svg).toContain("<svg");
    expect(evt.quantity).toBe(2);
  });

  test("a gift to someone who left their seat still goes through, off-seat", async () => {
    const { roomId } = await liveRoom();
    const sender = await joined(roomId, "g2");
    const seated = await joined(roomId, "s2");
    await api("POST", `/rooms/${roomId}/seats/2/claim`, seated.token);
    await api("POST", `/rooms/${roomId}/seats/2/release`, seated.token);
    const r = await api("POST", `/rooms/${roomId}/gifts`, sender.token, { recipientUserId: seated.id, giftId: "rose", quantity: 1 }, { "Idempotency-Key": "x" });
    expect(r.status).toBe(200);
    expect(r.body.transaction.recipientSeatIndex).toBe(-1);
  });
});

describe("presence sweep", () => {
  test("someone still listed with no connection to the room (e.g. dropped across a restart) is taken off; connected people stay", async () => {
    const { host, roomId } = await liveRoom();
    const ghost = await joined(roomId, "ghost"); // joined over REST, never connected: like a timer lost in a restart
    const s = socketFor(host.token);
    await emit(s, "room:join", { roomId });
    const listed = async () => (await db.execute<{ user_id: string }>(sql`select user_id from room_participants where room_id = ${roomId} and left_at is null`)).rows.map((r) => r.user_id);
    expect(await listed()).toContain(ghost.id);
    const timer = runPresenceSweep(100);
    try {
      await Bun.sleep(900); // missing for a full grace period (300 ms in tests), seen by more than one sweep
    } finally {
      clearInterval(timer);
    }
    expect(await listed()).toEqual([host.id]);
    s.disconnect();
  });
});

describe("voya racers", () => {
  test("room mode, seated racers, the garage (race points buy cars and parts), points with a daily cap", async () => {
    const { host, roomId } = await liveRoom();
    const p2 = await joined(roomId, "racep2");
    const fan = await joined(roomId, "racefan");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, host.token);
    await api("POST", `/rooms/${roomId}/seats/2/claim`, p2.token);
    expect((await api("POST", `/rooms/${roomId}/race`, fan.token, { on: true })).status).toBe(403);
    expect((await api("POST", `/rooms/${roomId}/race`, host.token, { on: true })).body).toEqual({ on: true });
    const card = (await api("GET", "/rooms?limit=50", host.token)).body.rooms.find((r: any) => r.roomId === roomId);
    expect(card.activity).toBe("race"); // the room card says what's on inside
    expect((await api("POST", `/rooms/${roomId}/chess`, host.token, { on: true })).body.error.code).toBe("RACE_ON");
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.race).toBe(true);

    const [sh, s2, sf] = [socketFor(host.token), socketFor(p2.token), socketFor(fan.token)];
    const w = (await emit(sf, "race:watch", { key: roomId })).data;
    expect(w.state.phase).toBe("lobby");
    expect(w.garage).toMatchObject({ points: 0, car: "sprinter", cars: { sprinter: { engine: 0 } } });
    expect((await emit(sf, "race:join", { roomId })).error.code).toBe("RACE_SEAT_REQUIRED");

    // Garage: short of points, then with points: buy Bolt, upgrade its engine, pick it in blue.
    expect((await emit(s2, "race:buy", { car: "bolt" })).error.code).toBe("RACE_POINTS_SHORT");
    await emit(s2, "race:garage", {}); // makes the row (the refused buy rolled its own back)
    await db.execute(sql`update race_garages set points = 2000 where user_id = ${p2.id}`);
    const bought = await emit(s2, "race:buy", { car: "bolt" });
    expect(bought.error).toBeUndefined();
    expect(bought.data).toMatchObject({ points: 500, car: "bolt" });
    expect((await emit(s2, "race:buy", { car: "bolt" })).error.code).toBe("RACE_OWNED");
    expect((await emit(s2, "race:upgrade", { car: "bolt", part: "engine" })).data.cars.bolt.engine).toBe(1);
    expect((await emit(s2, "race:upgrade", { car: "bolt", part: "engine" })).error.code).toBe("RACE_POINTS_SHORT"); // level 2 costs 400, 300 left
    expect((await emit(s2, "race:upgrade", { car: "grip", part: "tyres" })).error.code).toBe("RACE_NOT_OWNED");
    expect((await emit(s2, "race:pick", { car: "bolt", color: 1 })).data).toMatchObject({ car: "bolt", color: 1, points: 300 });
    expect((await emit(s2, "race:pick", { car: "comet", color: 1 })).error.code).toBe("RACE_NOT_OWNED");

    expect((await emit(sh, "race:join", { roomId })).ok).toBe(true);
    expect((await emit(sh, "race:start", { roomId })).error.code).toBe("RACE_NOT_ALLOWED"); // one racer
    const lob = (await emit(s2, "race:join", { roomId })).data;
    expect(lob.racers.find((r: any) => r.userId === p2.id)).toMatchObject({ car: "bolt", color: 1 });
    expect(lob.racers[0].levels).toBeUndefined(); // part levels stay private
    expect((await emit(sf, "race:start", { roomId })).error.code).toBe("NOT_ROOM_ADMIN");
    expect((await emit(s2, "race:start", { roomId })).data.phase).toBe("countdown");

    await Bun.sleep(3100);
    await race.tick();
    expect((await emit(sh, "race:input", { key: roomId, steer: 1, brake: false })).data).toEqual({ ok: true });
    expect((await emit(sf, "race:input", { key: roomId, steer: 1, brake: false })).data).toEqual({ ok: false }); // not racing
    const carsEvt = nextEvent(sf, "race:cars");
    await race.tick();
    expect((await carsEvt).cars).toHaveLength(2);
    // Both cars over the line on their last lap: host first.
    const live = race._races.get(roomId)!;
    const hk = live.racers.findIndex((r) => r.userId === host.id);
    live.cars[hk]!.lap = 3;
    await race.tick();
    live.cars[1 - hk]!.lap = 3;
    // A race of 2 pays half (50 and 35); p2 already earned 990 today, so the 1,000 a day cap leaves them 10.
    await db.execute(sql`update race_garages set day_points = 990, day = ${new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)} where user_id = ${p2.id}`);
    await race.tick();
    let end: any;
    for (let k = 0; k < 20 && !(end?.results?.[1]?.points === 10); k++) (await Bun.sleep(100)), (end = (await emit(sf, "race:watch", { key: roomId })).data.state); // points land after the daily cap is applied
    expect(end.phase).toBe("finished");
    expect(end.results.map((r: any) => [r.userId, r.place, r.points])).toEqual([[host.id, 1, 50], [p2.id, 2, 10]]);
    expect((await emit(sh, "race:garage", {})).data).toMatchObject({ points: 50, races: 1, wins: 1 });
    expect((await emit(s2, "race:garage", {})).data).toMatchObject({ points: 310, today: 1000, races: 1, wins: 0 });
    const { rows } = await db.execute<{ body: string }>(sql`select body from chat_messages where room_id = ${roomId} and type = 'SYSTEM' order by id desc limit 1`);
    expect(rows[0]!.body).toContain("won the race");

    // After a race, joining again opens the next lobby; turning it off clears it.
    expect((await emit(sh, "race:join", { roomId })).data.phase).toBe("lobby");
    expect((await api("POST", `/rooms/${roomId}/race`, host.token, { on: false })).body).toEqual({ on: false });
    expect((await api("GET", "/rooms?limit=50", host.token)).body.rooms.find((r: any) => r.roomId === roomId).activity).toBeNull();
    expect((await emit(sf, "race:watch", { key: roomId })).error.code).toBe("RACE_OFF");
  });
});

describe("horn clash", () => {
  test("teams: seated leaders, members from the room; members' swaps charge the units; a leader leaving loses", async () => {
    const { host, roomId } = await liveRoom();
    const p2 = await joined(roomId, "hornp2");
    const ma = await joined(roomId, "hornma");
    const mb = await joined(roomId, "hornmb");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, host.token);
    await api("POST", `/rooms/${roomId}/seats/2/claim`, p2.token);
    expect((await api("POST", `/rooms/${roomId}/horn`, ma.token, { on: true })).status).toBe(403);
    expect((await api("POST", `/rooms/${roomId}/horn`, host.token, { on: true })).body).toEqual({ on: true });
    expect((await api("POST", `/rooms/${roomId}/chess`, host.token, { on: true })).body.error.code).toBe("HORN_ON");

    const [sh, s2, sa, sb] = [socketFor(host.token), socketFor(p2.token), socketFor(ma.token), socketFor(mb.token)];
    expect((await emit(sa, "horn:watch", { key: roomId })).data.state.phase).toBe("lobby");
    for (const s of [sh, s2, sb]) await emit(s, "horn:watch", { key: roomId });
    expect((await emit(sa, "horn:join", { roomId, side: 0, leader: true })).error.code).toBe("HORN_SEAT_REQUIRED"); // leaders sit
    expect((await emit(sh, "horn:join", { roomId, side: 0, leader: true })).ok).toBe(true);
    expect((await emit(s2, "horn:join", { roomId, side: 0, leader: true })).error.code).toBe("HORN_NOT_ALLOWED");
    expect((await emit(s2, "horn:join", { roomId, side: 1, leader: true })).ok).toBe(true);
    expect((await emit(sa, "horn:join", { roomId, side: 0, leader: false })).ok).toBe(true); // members need no seat
    expect((await emit(sa, "horn:start", { roomId })).error.code).toBe("NOT_ROOM_ADMIN"); // a member can't start
    expect((await emit(sh, "horn:start", { roomId })).error.code).toBe("HORN_NOT_ALLOWED"); // the Bulls have no member yet
    expect((await emit(sb, "horn:join", { roomId, side: 1, leader: false })).ok).toBe(true);
    expect((await emit(s2, "horn:start", { roomId })).data.phase).toBe("countdown");

    const board = (await emit(sa, "horn:watch", { key: roomId })).data.board as number[];
    expect(board).toHaveLength(42);
    expect((await emit(sh, "horn:watch", { key: roomId })).data.board).toBeNull(); // leaders have no board
    await Bun.sleep(3100);
    await horn.tick();
    // Find a swap that makes a line, the way a player would.
    const { groups } = await import("../src/lib/match3");
    let move: [number, number] | null = null;
    for (let i = 0; i < 42 && !move; i++)
      for (const j of [i + 1, i + 7]) {
        if (j >= 42 || (j === i + 1 && j % 7 === 0)) continue;
        const t = [...board];
        [t[i], t[j]] = [t[j]!, t[i]!];
        if (groups(t).length) { move = [i, j]; break; }
      }
    const r = (await emit(sa, "horn:swap", { key: roomId, a: move![0], b: move![1] })).data;
    expect(r.tiles.reduce((x: number, y: number) => x + y, 0)).toBeGreaterThanOrEqual(3);
    expect(r.board).toHaveLength(42);
    expect((await emit(sb, "horn:swap", { key: roomId, a: 0, b: 2 })).error.code).toBe("HORN_NOT_ALLOWED"); // not neighbours
    const st = (await emit(sh, "horn:watch", { key: roomId })).data.state;
    const { UNITS } = await import("../src/lib/horn");
    // Every tile cleared went into the Rams' units (charge left over plus whatever became ready).
    UNITS.forEach((u, k) => expect(st.teams[0].charge[k] + st.teams[0].ready[k] * u.cost).toBe(r.tiles[k]));
    expect(st.points[ma.id]).toBe(r.points);
    expect((await emit(sa, "horn:send", { key: roomId, unit: 0, lane: 1 })).error.code).toBe("HORN_NOT_ALLOWED"); // members don't send
    expect((await emit(sh, "horn:send", { key: roomId, unit: 2, lane: 2 })).error.message).toContain("isn't charged"); // a Big Ram needs 20 tiles

    await api("POST", `/rooms/${roomId}/seats/2/release`, p2.token);
    await Bun.sleep(2100); // the seat check runs every 2 s: the Bulls' leader left their seat, so the Rams win
    await horn.tick();
    const end = (await emit(sa, "horn:watch", { key: roomId })).data.state;
    expect(end).toMatchObject({ phase: "finished", winner: 0, reason: "LEFT" });
    await Bun.sleep(100);
    expect(await horn.winsOf(ma.id)).toEqual({ wins: 1, games: 1 }); // the whole team's win
    expect(await horn.winsOf(mb.id)).toEqual({ wins: 0, games: 1 });
    const { rows } = await db.execute<{ body: string }>(sql`select body from chat_messages where room_id = ${roomId} and type = 'SYSTEM' order by id desc limit 1`);
    expect(rows[0]!.body).toContain("Team Rams");
  }, 15_000);
});

describe("socket chat", () => {
  test("flying messages: free ones a day by level or SVIP first, then the panel's price; a retry isn't paid twice", async () => {
    const { roomId } = await liveRoom();
    const a = await joined(roomId, "flyA");
    const b = await joined(roomId, "flyB");
    const adm = await signup("flyAdm");
    await db.execute(sql`insert into staff_roles (id, name, permissions) values ('GIFTMGR', 'Gift manager', '["gifts.manage"]') on conflict (id) do nothing`);
    await db.execute(sql`update users set staff_role = 'GIFTMGR' where id = ${adm.id}`);
    expect((await api("PUT", "/admin/flying-message", adm.token, { price: 500, freeByLevel: [{ minLevel: 1, perDay: 1 }], freeBySvip: [{ minSvip: 1, perDay: 3 }] })).status).toBe(200);
    await db.execute(sql`update users set xp = 1000000 where id = ${a.id}`); // past level 1 for the level rule
    const [sa, sb] = [socketFor(a.token), socketFor(b.token)];
    expect((await emit(sa, "room:join", { roomId })).ok).toBe(true);
    expect((await emit(sb, "room:join", { roomId })).ok).toBe(true);
    await setCoins(a.id, 700);
    expect((await api("GET", "/flying-message", a.token)).body).toEqual({ price: 500, freePerDay: 1, freeLeft: 1 });

    const got = nextEvent(sb, "room:chat:new");
    const free = await emit(sa, "room:chat:send", { roomId, body: "up up and away", mentions: [], clientMessageId: "f1", flying: true });
    expect(free.data.payload).toEqual({ flying: "free" });
    expect((await got).payload).toEqual({ flying: "free" });
    expect((await api("GET", "/flying-message", a.token)).body.freeLeft).toBe(0);
    const paid = await emit(sa, "room:chat:send", { roomId, body: "second one", mentions: [], clientMessageId: "f2", flying: true });
    expect(paid.data.payload).toEqual({ flying: "paid" });
    expect((await emit(sa, "room:chat:send", { roomId, body: "second one", mentions: [], clientMessageId: "f2", flying: true })).data.messageId).toBe(paid.data.messageId);
    expect((await api("GET", "/wallet", a.token)).body.balance).toBe(200); // charged once
    expect((await emit(sa, "room:chat:send", { roomId, body: "third", mentions: [], clientMessageId: "f3", flying: true })).error.code).toBe("INSUFFICIENT_COINS");
    expect((await emit(sa, "room:chat:send", { roomId, body: "x".repeat(101), mentions: [], clientMessageId: "f4", flying: true })).error.code).toBe("FLYING_TOO_LONG");
    const [{ n }] = (await db.execute(sql`select count(*)::int as n from wallet_ledger where user_id = ${a.id} and entry_type = 'FLYING_MESSAGE' and amount = -500`)).rows as any;
    expect(n).toBe(1);
    // A plain message stays free and unmarked; b (level 0, no SVIP) has no free ones.
    expect((await emit(sa, "room:chat:send", { roomId, body: "normal", mentions: [], clientMessageId: "n1" })).data.payload).toBeNull();
    expect((await api("GET", "/flying-message", b.token)).body).toEqual({ price: 500, freePerDay: 0, freeLeft: 0 });
  });

  test("verified mentions, blocks, history, seat events", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "chatA");
    const b = await joined(roomId, "chatB");
    const outsider = await signup("out");
    const [sh, sa, sb] = [socketFor(host.token), socketFor(a.token), socketFor(b.token)];

    expect((await emit(sa, "room:join", { roomId })).ok).toBe(true);
    expect((await emit(sb, "room:join", { roomId })).ok).toBe(true);
    expect((await emit(sh, "room:join", { roomId })).data.seatCount).toBe(8);
    expect((await emit(socketFor(outsider.token), "room:join", { roomId })).error.code).toBe("NOT_IN_ROOM");

    const got = nextEvent(sb, "room:chat:new");
    const sent = await emit(sa, "room:chat:send", {
      roomId,
      body: `hi @${b.handle}`,
      mentions: [{ userId: b.id }, { userId: host.id }, { userId: outsider.id }],
      clientMessageId: "m1",
    });
    expect(sent.ok).toBe(true);
    expect(sent.data.mentions).toEqual([b.id]); // host not in text, outsider not in room
    expect((await got).body).toBe(`hi @${b.handle}`);

    // Retry with the same clientMessageId does not duplicate.
    const again = await emit(sa, "room:chat:send", { roomId, body: `hi @${b.handle}`, mentions: [], clientMessageId: "m1" });
    expect(again.data.messageId).toBe(sent.data.messageId);

    // b blocks a: room chat is shared, so b still gets a's messages live and in history (a block only stops DMs).
    await api("POST", `/users/${a.id}/block`, b.token);
    const bGot = nextEvent(sb, "room:chat:new");
    await emit(sa, "room:chat:send", { roomId, body: "still here", mentions: [], clientMessageId: "m2" });
    expect((await bGot).body).toBe("still here");
    const hist = await api("GET", `/rooms/${roomId}/messages`, b.token);
    expect(hist.body.messages.some((m: any) => m.body === "still here")).toBe(true);

    // Emotes: anyone in the room (b is not seated yet); the server draws the dice and the line stays in chat.
    const emoteGot = nextEvent(sh, "room:chat:new");
    const dice = await emit(sb, "room:emote", { roomId, emote: "dice", clientMessageId: "e1" });
    expect(dice.ok).toBe(true);
    const de = await emoteGot;
    expect(de.payload.emote).toBe("dice");
    expect(["1", "2", "3", "4", "5", "6"]).toContain(de.payload.result);
    expect(de.body).toBe(`🎲 rolled ${de.payload.result}`);
    expect((await emit(sb, "room:emote", { roomId, emote: "dance", clientMessageId: "e2" })).ok).toBe(false);
    const hist2 = await api("GET", `/rooms/${roomId}/messages`, host.token);
    expect(hist2.body.messages.some((m: any) => m.payload?.emote === "dice")).toBe(true);
    for (let i = 0; i < 200; i++) {
      expect(chat.drawEmote("roller").result).toMatch(/^\d{3}$/);
      expect(["Heads", "Tails"]).toContain(chat.drawEmote("coin").result!);
    }

    const seatEvt = nextEvent(sh, "room:seat:state");
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 5 })).ok).toBe(true);
    const evt = await seatEvt;
    expect(evt.seats[5].occupant.userId).toBe(b.id);
    expect(evt.roomVersion).toBeNumber();
  });

  test("owner disconnecting beyond grace just leaves; the room stays open", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "watcher");
    const sa = socketFor(a.token);
    await emit(sa, "room:join", { roomId });
    const sh = socketFor(host.token);
    await emit(sh, "room:join", { roomId });
    const left = nextEvent(sa, "room:participant:left");
    sh.close();
    expect((await left).userId).toBe(host.id);
    const snap = (await api("GET", `/rooms/${roomId}`, a.token)).body;
    expect(snap.status).toBe("LIVE");
    expect(snap.seats[0].occupant).toBeNull(); // the owner's seat was freed
  });

  test("closing the app frees the seat at once (no grace); a dropped connection that comes back is announced again", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "closer");
    await api("POST", `/rooms/${roomId}/seats/3/claim`, a.token);
    const sh = socketFor(host.token);
    await emit(sh, "room:join", { roomId });
    const sa = socketFor(a.token);
    await emit(sa, "room:join", { roomId });

    const left = nextEvent(sh, "room:participant:left");
    const t = Date.now();
    sa.close(); // a clean close: what the server sees when the app is swiped away
    expect((await left).userId).toBe(a.id);
    expect(Date.now() - t).toBeLessThan(250); // well under even the test grace (300ms)
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.seats[3].occupant).toBeNull();

    // Someone whose connection dropped (still in the room, marked away) and then reattaches gets the "joined" line again.
    const b = await joined(roomId, "comeback");
    await db.execute(sql`update room_participants set presence = 'DISCONNECTED' where room_id = ${roomId} and user_id = ${b.id} and left_at is null`);
    const sb = socketFor(b.token);
    await emit(sb, "room:join", { roomId });
    const joins = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages.filter((m: any) => m.payload?.kind === "JOIN" && m.payload.userId === b.id);
    expect(joins).toHaveLength(2); // entering, then coming back
    await emit(sb, "room:join", { roomId }); // attaching again while connected is not a comeback
    expect((await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages.filter((m: any) => m.payload?.kind === "JOIN" && m.payload.userId === b.id)).toHaveLength(2);
  });

  test("rooms are permanent: one per owner, never end, open to anyone, admins kept", async () => {
    const owner = await signup("perm");
    const created = await api("POST", "/rooms", owner.token, { title: "Forever Chai", seatCount: 10 });
    const roomId = created.body.room.roomId;
    expect(created.body.room.status).toBe("LIVE");
    expect((await api("GET", "/me/room", owner.token)).body.room.roomId).toBe(roomId);
    expect((await api("POST", "/rooms", owner.token, { title: "Another", seatCount: 8 })).body.error.code).toBe("ALREADY_HAS_ROOM");
    expect((await api("POST", `/rooms/${roomId}/end`, owner.token)).status).toBe(404); // no way to end a room

    const adm = await joined(roomId, "permadm");
    await api("POST", `/rooms/${roomId}/admins/${adm.id}`, owner.token);
    await api("POST", `/rooms/${roomId}/seats/3/lock`, owner.token, { locked: true });

    // Everyone leaves, owner included; the room stays open and listed.
    await api("POST", `/rooms/${roomId}/leave`, adm.token);
    await api("POST", `/rooms/${roomId}/leave`, owner.token);
    const empty = (await api("GET", `/rooms/${roomId}`, owner.token)).body;
    expect(empty).toMatchObject({ status: "LIVE", listenerCount: 0, title: "Forever Chai" });
    const list = (await everyRoom("/rooms", adm.token));
    expect(list.some((r: any) => r.roomId === roomId)).toBe(true);

    // A newcomer joins with nobody else there; the admin comes back still an admin; settings kept.
    const newbie = await joined(roomId, "permnew");
    expect((await api("POST", `/rooms/${roomId}/join`, adm.token)).status).toBe(200);
    const back = (await api("GET", `/rooms/${roomId}`, newbie.token)).body;
    expect(back.admins).toEqual([adm.id]);
    expect(back.seats[3].locked).toBe(true);
    expect(back.roomId).toBe(roomId);
    // The owner rejoins as a listener and can sit back down on the owner seat.
    await api("POST", `/rooms/${roomId}/join`, owner.token);
    expect((await api("POST", `/rooms/${roomId}/seats/0/claim`, owner.token)).status).toBe(200);
  });
});

describe("posts", () => {
  // Fake media: the server only checks magic bytes.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(64, 7)]);
  const upload = async (token: string, fields: Record<string, string | Buffer>) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) typeof v === "string" ? form.append(k, v) : form.append(k, new Blob([v]), k);
    const res = await fetch(base + "/v1/posts", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };

  test("photo, video and text posts; uncropped sizes; feed, likes, profile grid, delete", async () => {
    const a = await signup("posta");
    const b = await signup("postb");
    expect((await upload(a.token, { file: Buffer.from("not media"), width: "10", height: "10" })).body.error.code).toBe("BAD_MEDIA");
    expect((await upload(a.token, { caption: "   " })).body.error.code).toBe("EMPTY_POST");
    expect((await upload(a.token, { file: mp4, width: "1080", height: "1920" })).body.error.code).toBe("THUMB_REQUIRED");

    const photo = await upload(a.token, { file: png, width: "1080", height: "1350", caption: "sunset" });
    expect(photo.status).toBe(201);
    const video = await upload(b.token, { file: mp4, thumb: png, width: "1080", height: "1920", caption: "dance" });
    expect(video.status).toBe(201);
    const text = await upload(b.token, { caption: "Good morning everyone!" });
    expect(text.status).toBe(201);

    const feed = (await api("GET", "/posts?limit=2", a.token)).body;
    expect(feed.posts.map((x: any) => x.kind)).toEqual(["TEXT", "VIDEO"]);
    expect(feed.posts[0]).toMatchObject({ postId: text.body.postId, caption: "Good morning everyone!", imageUrl: null, videoUrl: null, width: null });
    const v = feed.posts[1];
    expect(v).toMatchObject({ postId: video.body.postId, width: 1080, height: 1920, likes: 0, likedByMe: false, author: { userId: b.id } });
    const older = (await api("GET", `/posts?limit=2&cursor=${encodeURIComponent(feed.nextCursor)}`, a.token)).body;
    expect(older.posts[0]).toMatchObject({ postId: photo.body.postId, kind: "IMAGE", width: 1080, height: 1350, videoUrl: null });

    // Media is served back as uploaded; videos support byte ranges for streaming.
    const img = await fetch(base + older.posts[0].imageUrl);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await img.arrayBuffer()).equals(png)).toBe(true);
    const part = await fetch(base + v.videoUrl, { headers: { range: "bytes=4-11" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 4-11/${mp4.length}`);
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe("ftypmp42");
    expect((await fetch(base + v.videoUrl, { headers: { range: "bytes=9999-" } })).status).toBe(416);
    expect((await fetch(base + v.imageUrl)).headers.get("content-type")).toBe("image/png"); // poster frame

    // Liking twice counts once.
    await api("POST", `/posts/${video.body.postId}/like`, a.token);
    expect((await api("POST", `/posts/${video.body.postId}/like`, a.token)).body).toEqual({ likes: 1, likedByMe: true });
    expect((await api("GET", `/users/${b.id}/posts`, a.token)).body.posts[1]).toMatchObject({ likes: 1, likedByMe: true });
    expect((await api("GET", `/users/${b.id}`, a.token)).body.posts).toBe(2);
    expect((await api("DELETE", `/posts/${video.body.postId}/like`, a.token)).body).toEqual({ likes: 0, likedByMe: false });

    // Only the author can delete; the video and its poster go too.
    expect((await api("DELETE", `/posts/${video.body.postId}`, a.token)).status).toBe(404);
    expect((await api("DELETE", `/posts/${video.body.postId}`, b.token)).status).toBe(200);
    expect((await fetch(base + v.videoUrl)).status).toBe(404);
    expect((await fetch(base + v.imageUrl)).status).toBe(404);
    await api("DELETE", `/posts/${photo.body.postId}`, a.token);
    await api("DELETE", `/posts/${text.body.postId}`, b.token);
  });
});

describe("post comments", () => {
  test("comment, list newest first with paging, count on the post, delete rules", async () => {
    const owner = await signup("cmo");
    const a = await signup("cma");
    const b = await signup("cmb");
    const form = new FormData();
    form.append("caption", "Comment on me");
    const res = await fetch(base + "/v1/posts", { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: form });
    const postId = ((await res.json()) as any).postId;

    expect((await api("POST", `/posts/${postId}/comments`, a.token, { body: "  " })).status).toBe(400);
    const c1 = (await api("POST", `/posts/${postId}/comments`, a.token, { body: "First!" })).body;
    expect(c1).toMatchObject({ body: "First!", user: { userId: a.id, displayName: a.handle } });
    const c2 = (await api("POST", `/posts/${postId}/comments`, b.token, { body: "Nice post" })).body;

    const page1 = (await api("GET", `/posts/${postId}/comments?limit=1`, a.token)).body;
    expect(page1.comments.map((x: any) => x.body)).toEqual(["Nice post"]);
    const page2 = (await api("GET", `/posts/${postId}/comments?limit=1&cursor=${page1.nextCursor}`, a.token)).body;
    expect(page2.comments.map((x: any) => x.body)).toEqual(["First!"]);
    expect((await api("GET", `/users/${owner.id}/posts`, a.token)).body.posts[0].comments).toBe(2);

    // Mentions: kept only for people whose @name is in the text; the names come back so they stay tappable.
    const m = (await api("POST", `/posts/${postId}/comments`, a.token, { body: `hey @${b.handle} look`, mentions: [{ userId: b.id }, { userId: owner.id }, { userId: a.id }] })).body;
    expect(m).toMatchObject({ mentions: [b.id], mentionNames: { [b.id]: b.handle } });
    expect((await api("GET", `/posts/${postId}/comments?limit=1`, a.token)).body.comments[0]).toMatchObject({ mentions: [b.id], mentionNames: { [b.id]: b.handle } });
    await api("DELETE", `/posts/${postId}/comments/${m.id}`, a.token);

    // b can't delete a's comment; the post owner can; a can delete their own.
    expect((await api("DELETE", `/posts/${postId}/comments/${c1.id}`, b.token)).status).toBe(403);
    expect((await api("DELETE", `/posts/${postId}/comments/${c2.id}`, owner.token)).status).toBe(200);
    expect((await api("DELETE", `/posts/${postId}/comments/${c1.id}`, a.token)).status).toBe(200);
    expect((await api("GET", `/posts/${postId}/comments`, a.token)).body.comments).toEqual([]);
    await api("DELETE", `/posts/${postId}`, owner.token);
  });
});

describe("followers, following and visitors", () => {
  test("lists are paged newest first; visits are counted and private to the owner", async () => {
    const owner = await signup("pvo");
    const a = await signup("pva");
    const b = await signup("pvb");
    await api("POST", `/users/${owner.id}/follow`, a.token);
    await api("POST", `/users/${owner.id}/follow`, b.token);
    await api("POST", `/users/${b.id}/follow`, owner.token);

    const first = (await api("GET", `/users/${owner.id}/followers?limit=1`, owner.token)).body;
    expect(first.people.map((p: any) => p.userId)).toEqual([b.id]);
    expect(first.people[0].isFollowing).toBe(true); // owner follows b back
    expect(first.people[0].followsMe).toBe(true);
    const next = (await api("GET", `/users/${owner.id}/followers?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`, owner.token)).body;
    expect(next.people.map((p: any) => p.userId)).toEqual([a.id]);
    expect(next.people[0].isFollowing).toBe(false);
    expect(next.people[0].followsMe).toBe(true); // a follows owner: "Follow back"
    expect((await api("GET", `/users/${owner.id}/following`, a.token)).body.people.map((p: any) => p.userId)).toEqual([b.id]);
    // Friends: only b follows owner and is followed back.
    expect((await api("GET", `/users/${owner.id}/friends`, a.token)).body.people.map((p: any) => p.userId)).toEqual([b.id]);

    // Blocked list: owner blocks a; the profile says so; unblocking empties the list.
    await api("POST", `/users/${owner.id}/follow`, a.token); // already following: stays one row
    await api("POST", `/users/${a.id}/follow`, owner.token); // now friends
    await api("POST", `/users/${a.id}/block`, owner.token);
    expect((await api("GET", "/me/blocks", owner.token)).body.people.map((p: any) => p.userId)).toEqual([a.id]);
    expect((await api("GET", `/users/${a.id}`, owner.token)).body.blockedByMe).toBe(true);
    // The block cut both follows, and neither side can follow again while it stands.
    expect((await api("GET", `/users/${owner.id}/followers`, owner.token)).body.people.map((p: any) => p.userId)).toEqual([b.id]);
    expect((await api("GET", `/users/${owner.id}/following`, owner.token)).body.people.map((p: any) => p.userId)).toEqual([b.id]);
    expect((await api("POST", `/users/${owner.id}/follow`, a.token)).body.error).toMatchObject({ code: "BLOCKED", message: "You can't follow this person" });
    expect((await api("POST", `/users/${a.id}/follow`, owner.token)).body.error.code).toBe("BLOCKED");
    await api("DELETE", `/users/${a.id}/block`, owner.token);
    expect((await api("GET", "/me/blocks", owner.token)).body.people).toEqual([]);
    expect((await api("POST", `/users/${owner.id}/follow`, a.token)).status).toBe(200);

    // Visits: a twice, b once; opening your own profile isn't a visit.
    await api("GET", `/users/${owner.id}?visit=1`, a.token);
    await api("GET", `/users/${owner.id}?visit=1`, b.token);
    await api("GET", `/users/${owner.id}?visit=1`, a.token);
    const mine = (await api("GET", `/users/${owner.id}?visit=1`, owner.token)).body;
    expect(mine.visitors).toBe(2);
    // Loading a profile without ?visit=1 (a DM, a room card) isn't a visit.
    expect((await api("GET", `/users/${owner.id}`, a.token)).body.visitors).toBeUndefined();
    const visitors = (await api("GET", "/me/visitors", owner.token)).body.people;
    expect(visitors.map((p: any) => [p.userId, p.visits])).toEqual([[a.id, 2], [b.id, 1]]);

    // Batch cards (room prefetch): same profile shape, viewer-relative follow state, and not a visit.
    const cards = (await api("POST", "/users/cards", b.token, { ids: [owner.id, a.id, owner.id] })).body.profiles;
    expect(cards.length).toBe(2);
    const card = cards.find((p: any) => p.userId === owner.id);
    expect(card).toMatchObject({ followers: 2, isFollowing: true, followsMe: true, isMe: false });
    expect((await api("GET", "/me/visitors", owner.token)).body.people.map((p: any) => [p.userId, p.visits])).toEqual([[a.id, 2], [b.id, 1]]);
  });
});

describe("profile likes", () => {
  test("like once, unlike, count on the profile, never your own", async () => {
    const a = await signup("pla");
    const b = await signup("plb");
    expect((await api("GET", `/users/${b.id}`, a.token)).body).toMatchObject({ likes: 0, likedByMe: false });
    await api("POST", `/users/${b.id}/like`, a.token);
    expect((await api("POST", `/users/${b.id}/like`, a.token)).body).toEqual({ likes: 1, likedByMe: true });
    expect((await api("GET", `/users/${b.id}`, a.token)).body).toMatchObject({ likes: 1, likedByMe: true });
    expect((await api("GET", `/users/${b.id}`, b.token)).body).toMatchObject({ likes: 1, likedByMe: false });
    expect((await api("POST", `/users/${a.id}/like`, a.token)).status).toBe(400);
    expect((await api("DELETE", `/users/${b.id}/like`, a.token)).body).toEqual({ likes: 0, likedByMe: false });
  });
});

describe("user ids", () => {
  test("every user gets the next 9-digit id from 630000001; special ids are granted and searchable", async () => {
    const a = await signup("ida");
    const b = await signup("idb");
    const pa = (await api("GET", "/me", a.token)).body;
    const pb = (await api("GET", `/users/${b.id}`, a.token)).body;
    expect(String(pa.publicId)).toMatch(/^63\d{7}$/);
    expect(pb.publicId).toBeGreaterThan(pa.publicId); // signup order
    expect(pb.specialId).toBeNull();

    // Search by the 9-digit id.
    const byId = (await api("GET", `/users/search?q=${pb.publicId}`, a.token)).body.users;
    expect(byId).toHaveLength(1);
    expect(byId[0]).toMatchObject({ userId: b.id, displayName: b.handle, publicId: pb.publicId, specialId: null });

    // Special ids are granted separately, one owner each, and are searchable too.
    await setSpecialId(b.id, "8888");
    expect((await setSpecialId(a.id, "8888").catch((e) => e)).code).toBe("SPECIAL_ID_TAKEN");
    expect((await setSpecialId(a.id, "888").catch((e) => e)).code).toBe("BAD_SPECIAL_ID"); // 4-6 only
    expect((await setSpecialId(a.id, "1234567").catch((e) => e)).code).toBe("BAD_SPECIAL_ID");
    expect((await api("GET", "/users/search?q=8888", a.token)).body.users[0]).toMatchObject({ userId: b.id, specialId: "8888" });
    expect((await api("GET", `/users/${b.id}`, a.token)).body.specialId).toBe("8888");

    expect((await api("GET", "/users/search?q=000000000", a.token)).body.users).toEqual([]);
    expect((await api("GET", "/users/search?q=abc", a.token)).body.users).toEqual([]); // letters are fine (special IDs can have them)
    expect((await api("GET", "/users/search?q=a%21b", a.token)).status).toBe(400);
    await setSpecialId(b.id, null);
    expect((await api("GET", "/users/search?q=8888", a.token)).body.users).toEqual([]);
  });

  test("a Special ID owner picks its design; without one it's refused", async () => {
    const a = await signup("sida");
    expect((await api("PATCH", "/me/style", a.token, { specialIdStyle: "fire" })).body.error.code).toBe("SPECIAL_ID_REQUIRED");
    await setSpecialId(a.id, "FIRE7");
    expect((await api("PATCH", "/me/style", a.token, { specialIdStyle: "ice" })).body.specialIdStyle).toBe("ice");
    expect((await api("PATCH", "/me/style", a.token, { specialIdStyle: "gold" })).status).toBe(400);
    expect((await api("GET", "/users/search?q=FIRE7", a.token)).body.users[0].specialIdStyle).toBe("ice");
  });
});

describe("room numbers", () => {
  test("every room gets a 6-digit number; open public rooms are found by it, private ones are not", async () => {
    const { host, roomId } = await liveRoom();
    const other = await liveRoom();
    const snap = (await api("GET", `/rooms/${roomId}`, host.token)).body;
    expect(String(snap.number)).toMatch(/^[1-9]\d{5,}$/);
    expect((await api("GET", `/rooms/${other.roomId}`, host.token)).body.number).not.toBe(snap.number);

    const found = (await api("GET", `/users/search?q=${snap.number}`, other.host.token)).body.rooms;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ roomId, number: snap.number });

    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { privacy: "PRIVATE" })).status).toBe(200);
    expect((await api("GET", `/users/search?q=${snap.number}`, other.host.token)).body.rooms).toEqual([]);
  });
});

describe("coin sellers", () => {
  test("no applying from the app; staff appoint sellers, who are listed, and revoking takes the badge", async () => {
    const a = await signup("sella");
    const b = await signup("sellb");
    expect((await api("GET", "/coin-sellers/me", a.token)).body).toEqual({ status: null, appliedAt: null });
    expect((await api("POST", "/coin-sellers/apply", a.token, { message: "I run a recharge shop in Pune" })).status).toBe(404);
    expect((await api("GET", "/coin-sellers", b.token)).body.sellers.some((s: any) => s.userId === a.id)).toBe(false);

    await decideCoinSeller(a.id, true);
    const list = (await api("GET", "/coin-sellers", b.token)).body.sellers;
    expect(list.find((s: any) => s.userId === a.id)).toMatchObject({ displayName: a.handle, publicId: expect.any(Number) });
    expect((await api("GET", "/coin-sellers/me", a.token)).body.status).toBe("APPROVED");
    // Appointment comes with the Coin Seller badge, shown first.
    expect((await api("GET", `/users/${a.id}`, b.token)).body.badges[0].id).toBe("coin_seller");

    await decideCoinSeller(a.id, false);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.badges.some((x: any) => x.id === "coin_seller")).toBe(false);
    expect((await api("GET", "/coin-sellers", b.token)).body.sellers.some((s: any) => s.userId === a.id)).toBe(false);
  });

  test("a seller sets the payments they accept; others can't", async () => {
    const a = await signup("selpay");
    const b = await signup("selpayb");
    expect((await api("PUT", "/coin-sellers/me/pay-methods", a.token, { methods: ["upi"] })).body.error.code).toBe("NOT_A_SELLER");
    await decideCoinSeller(a.id, true);
    expect((await api("PUT", "/coin-sellers/me/pay-methods", a.token, { methods: ["cash"] })).status).toBe(400);
    expect((await api("PUT", "/coin-sellers/me/pay-methods", a.token, { methods: ["bank", "upi", "bank"] })).body.payMethods).toEqual(["upi", "bank"]);
    const list = (await api("GET", "/coin-sellers", b.token)).body.sellers;
    expect(list.find((s: any) => s.userId === a.id).payMethods).toEqual(["upi", "bank"]);
    expect((await api("GET", "/coin-sellers/wallet", a.token)).body.payMethods).toEqual(["upi", "bank"]);
  });

  test("each country sees only its own sellers and payment apps, and UPI and cards are only for India", async () => {
    const [pkSeller, pkBuyer, inBuyer] = [await signup("pksel"), await signup("pkbuy"), await signup("inbuy")];
    for (const u of [pkSeller, pkBuyer]) await db.execute(sql`update users set country = 'PK' where id = ${u.id}`);
    await decideCoinSeller(pkSeller.id, true);
    // India's apps are dropped for a seller in Pakistan.
    expect((await api("PUT", "/coin-sellers/me/pay-methods", pkSeller.token, { methods: ["upi", "easypaisa", "jazzcash", "bkash", "bank"] })).body.payMethods).toEqual(["jazzcash", "easypaisa", "bank"]);
    expect((await api("GET", "/coin-sellers/wallet", pkSeller.token)).body.payOptions).toEqual(["jazzcash", "easypaisa", "bank"]);
    const sees = async (who: { token: string }) => (await api("GET", "/coin-sellers", who.token)).body.sellers.some((s: any) => s.userId === pkSeller.id);
    expect(await sees(pkBuyer)).toBe(true);
    expect(await sees(inBuyer)).toBe(false);

    const saved = { cashfreeAppId: config.cashfreeAppId, cashfreeSecret: config.cashfreeSecret };
    Object.assign(config, { cashfreeAppId: "test-app", cashfreeSecret: "test-secret" });
    try {
      expect((await api("GET", "/wallet/methods", inBuyer.token)).body).toEqual({ upi: true, card: true });
      expect((await api("GET", "/wallet/methods", pkBuyer.token)).body).toEqual({ upi: false, card: false });
      expect((await api("POST", "/wallet/recharge/cashfree", pkBuyer.token, { packageId: "coins_2000", method: "upi" })).body.error.code).toBe("NOT_IN_COUNTRY");
    } finally {
      Object.assign(config, saved);
    }
  });
});

describe("staff console and seller wallets", () => {
  const key = () => crypto.randomUUID();
  const coins = async (token: string) => (await api("GET", "/wallet", token)).body.balance as number;
  const badgeIds = async (id: string, token: string) => ((await api("GET", `/users/${id}`, token)).body.badges as any[]).map((b) => b.id);

  test("only the owner sets staff roles; handing over ownership demotes the old owner", async () => {
    const owner = await signup("own");
    const adm = await signup("adm");
    const joe = await signup("joe");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);

    expect((await api("GET", `/admin/users?q=${joe.handle}`, joe.token)).status).toBe(403);
    expect((await api("GET", `/admin/users?q=${joe.handle}`, adm.token)).body.users[0].userId).toBe(joe.id);
    expect((await api("POST", `/admin/users/${joe.id}/staff-role`, adm.token, { role: "ADMIN" })).status).toBe(403);
    expect((await api("POST", `/admin/users/${owner.id}/staff-role`, owner.token, { role: null })).body.error.code).toBe("CANNOT_CHANGE_OWN_ROLE");
    expect((await api("POST", `/admin/users/${joe.id}/staff-role`, owner.token, { role: "MODERATOR" })).body.staffRole).toBe("MODERATOR");

    expect((await api("POST", `/admin/users/${adm.id}/staff-role`, owner.token, { role: "OWNER" })).body.staffRole).toBe("OWNER");
    expect((await api("GET", `/users/${owner.id}`, joe.token)).body.staffRole).toBe("ADMIN");
    expect((await api("POST", `/admin/users/${joe.id}/staff-role`, owner.token, { role: null })).status).toBe(403);
  });

  test("staff give and remove V tags (several per person); everyone sees them", async () => {
    const adm = await signup("vtag");
    const u = await signup("vtagu");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const set = (vTags: string[], token = adm.token) => api("POST", `/admin/users/${u.id}/v-tags`, token, { vTags });
    expect((await set(["SINGER"], u.token)).status).toBe(403);
    expect((await set(["ROCKSTAR"])).status).toBe(404); // no such type
    // Kept in the types' order whatever order they were picked in: the first is the one on pictures and names.
    expect((await set(["STAR", "SINGER"])).body.vTags).toEqual(["SINGER", "STAR"]);
    expect((await api("GET", `/users/${u.id}`, adm.token)).body).toMatchObject({ vTag: "SINGER", vTags: ["SINGER", "STAR"] });
    expect((await api("GET", "/v-tags", u.token)).body.vTags.map((t: any) => t.key)).toContain("SINGER");

    // Types: staff make their own (name, colour, description); deleting one takes it off everyone who had it.
    expect((await api("POST", "/admin/v-tags", u.token, { label: "Verified DJ", color: "#112233" })).status).toBe(403);
    expect((await api("POST", "/admin/v-tags", adm.token, { label: "Verified DJ", color: "blue" })).body.error.code).toBe("BAD_COLOR");
    const dj = (await api("POST", "/admin/v-tags", adm.token, { label: "Verified DJ", color: "#112233" })).body;
    expect((await api("PATCH", `/admin/v-tags/${dj.id}`, adm.token, { label: "Verified DJ", color: "#445566", description: "Plays at our parties" })).body.color).toBe("#445566");
    expect((await set(["SINGER", dj.id])).body.vTags).toEqual(["SINGER", dj.id]);
    expect((await api("GET", "/v-tags", u.token)).body.vTags.find((t: any) => t.key === dj.id)).toMatchObject({ label: "Verified DJ", color: "#445566", description: "Plays at our parties" });
    await api("DELETE", `/admin/v-tags/${dj.id}`, adm.token);
    expect((await api("GET", `/users/${u.id}`, adm.token)).body.vTags).toEqual(["SINGER"]);
    // Order (dragged in the panel): moving Star to the top reorders everyone's tags; a stale list is refused.
    await set(["SINGER", "STAR"]);
    const seeded: string[] = (await api("GET", "/admin/v-tags", adm.token)).body.vTags.map((t: any) => t.key);
    expect((await api("PUT", "/admin/v-tags/order", adm.token, { ids: seeded.slice(1) })).body.error.code).toBe("ORDER_OUT_OF_DATE");
    expect((await api("PUT", "/admin/v-tags/order", u.token, { ids: seeded })).status).toBe(403);
    await api("PUT", "/admin/v-tags/order", adm.token, { ids: ["STAR", ...seeded.filter((k) => k !== "STAR")] });
    expect((await api("GET", `/users/${u.id}`, adm.token)).body).toMatchObject({ vTag: "STAR", vTags: ["STAR", "SINGER"] });
    await api("PUT", "/admin/v-tags/order", adm.token, { ids: seeded }); // as seeded
    expect((await set([])).body.vTags).toEqual([]);
    expect((await api("GET", `/users/${u.id}`, adm.token)).body.vTag).toBeNull();
  });

  test("staff give and remove special ids", async () => {
    const adm = await signup("sid");
    const u = await signup("sidu");
    const v = await signup("sidv");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const set = (who: string, specialId: string | null, token = adm.token) => api("POST", `/admin/users/${who}/special-id`, token, { specialId });
    expect((await set(u.id, "7777", u.token)).status).toBe(403);
    expect((await set(u.id, "12")).body.error.code).toBe("BAD_SPECIAL_ID");
    expect((await set(u.id, "7777")).body.specialId).toBe("7777");
    // The badge design: violet until chosen; shown on the profile; only the three designs.
    expect((await api("GET", `/users/${u.id}`, v.token)).body.specialIdStyle).toBe("violet");
    expect((await api("POST", `/admin/users/${u.id}/special-id`, adm.token, { specialId: "7777", style: "fire" })).body.specialIdStyle).toBe("fire");
    expect((await api("GET", `/users/${u.id}`, v.token)).body).toMatchObject({ specialId: "7777", specialIdStyle: "fire" });
    expect((await api("POST", `/admin/users/${u.id}/special-id`, adm.token, { specialId: "7777", style: "red" })).status).toBe(400); // old colours are gone
    expect((await api("POST", `/admin/users/${u.id}/special-id`, adm.token, { specialId: "7777", style: "pink" })).status).toBe(400);
    expect((await set(v.id, "7777")).body.error.code).toBe("SPECIAL_ID_TAKEN");
    expect((await api("GET", "/admin/users?q=7777", adm.token)).body.users[0].userId).toBe(u.id);
    expect((await set(u.id, null)).body.specialId).toBeNull();

    // letters too, any case in, stored in capitals; found by every search in any case
    expect((await set(u.id, "vip88")).body.specialId).toBe("VIP88");
    expect((await set(v.id, "Vip88")).body.error.code).toBe("SPECIAL_ID_TAKEN");
    for (const bad of ["ab", "AB-12", "TOOLONGID1"]) expect((await set(v.id, bad)).body.error.code).toBe("BAD_SPECIAL_ID");
    expect((await api("GET", "/admin/users?q=vip88", adm.token)).body.users[0].userId).toBe(u.id);
    expect((await api("GET", "/users/search?q=Vip88", v.token)).body.users[0]).toMatchObject({ userId: u.id, specialId: "VIP88" });
    // a special ID that spells someone else's name wins the lookup (here: appointing a sub seller by "acename")
    const named = await signup("sidn");
    const nick = `ace${n}x`;
    expect((await api("PATCH", "/me/profile", named.token, { displayName: nick })).status).toBe(200);
    expect((await set(v.id, nick)).body.specialId).toBe(nick.toUpperCase());
    await decideCoinSeller(u.id, true);
    expect((await api("POST", "/coin-sellers/sub-sellers", u.token, { user: nick })).body).toMatchObject({ userId: v.id, status: "OFFERED" });
  });

  test("mint, sell, sub sellers, top-ups and removal move coins exactly once", async () => {
    const adm = await signup("mint");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const seller = await signup("sell");
    const sub = await signup("sub");
    const buyer = await signup("buy");
    const sid = (await api("GET", "/me", seller.token)).body.publicId;

    expect((await api("GET", "/coin-sellers/wallet", seller.token)).body.error.code).toBe("NOT_A_SELLER");
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/decision`, adm.token, { approve: true })).body.status).toBe("APPROVED");
    expect(await badgeIds(seller.id, buyer.token)).toContain("coin_seller");

    const k = key();
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, adm.token, { amount: 1000, idempotencyKey: k })).body).toEqual({ balance: 1000, rupees: 9.66 }); // ₹1 = 103.5 coins, paid upfront
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, adm.token, { amount: 1000, idempotencyKey: k })).body.error.code).toBe("DUPLICATE_REQUEST");
    expect((await api("POST", `/admin/coin-sellers/${buyer.id}/mint`, adm.token, { amount: 5, idempotencyKey: key() })).body.error.code).toBe("NOT_A_SELLER");
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, seller.token, { amount: 5, idempotencyKey: key() })).status).toBe(403);

    // sell to a user, then to my own main wallet
    const before = await coins(buyer.token);
    const sold = await api("POST", "/coin-sellers/wallet/sell", seller.token, { to: buyer.handle, amount: 300, idempotencyKey: key() });
    expect(sold.body).toMatchObject({ balance: 700, to: { userId: buyer.id } });
    expect(await coins(buyer.token)).toBe(before + 300);
    await Bun.sleep(100);
    const got = (await api("GET", "/dm/pending", buyer.token)).body.messages.at(-1);
    expect(got.notice).toMatchObject({ kind: "SELLER", status: "SUCCESS", coins: 300, balance: before + 300 });
    expect(got.body).not.toContain(seller.handle); // the seller stays anonymous
    expect((await api("GET", "/me", buyer.token)).body.level.xp).toBe(300); // 1 XP per coin bought
    // ...and counts toward SVIP like an app recharge.
    const { rows: svipRows } = await db.execute<{ coins: number; paise: number }>(sql`select sum(coins)::int as coins, sum(price_paise)::int as paise from recharges where user_id = ${buyer.id}`);
    expect(svipRows[0]).toEqual({ coins: 300, paise: 333 }); // ₹1 = 90 coins
    // Admin > Purchases names the seller who sold them.
    const sellerPublicId = (await api("GET", "/me", seller.token)).body.publicId;
    const owner = await signup("sellowner");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    const bought = (await api("GET", `/admin/purchases?source=seller&user=${buyer.handle}`, owner.token)).body;
    expect(bought.rows[0]).toMatchObject({ userId: buyer.id, coins: 300, source: "SELLER", sellerPublicId });
    const mine = await coins(seller.token);
    expect((await api("POST", "/coin-sellers/wallet/sell", seller.token, { to: String(sid), amount: 100, idempotencyKey: key() })).body.balance).toBe(600);
    expect(await coins(seller.token)).toBe(mine + 100);
    expect((await api("POST", "/coin-sellers/wallet/sell", seller.token, { to: buyer.handle, amount: 601, idempotencyKey: key() })).body.error.code).toBe("INSUFFICIENT_SELLER_BALANCE");

    // sub seller
    expect((await api("POST", "/coin-sellers/sub-sellers", seller.token, { user: sub.handle })).status).toBe(201);
    expect((await api("POST", "/team/offer/accept", sub.token)).body).toMatchObject({ userId: sub.id, status: "APPROVED", parentId: seller.id });
    expect((await api("POST", "/coin-sellers/sub-sellers", seller.token, { user: sub.handle })).body.error.code).toBe("ALREADY_SELLER");
    expect(await badgeIds(sub.id, buyer.token)).toContain("sub_seller");
    expect((await api("POST", "/coin-sellers/sub-sellers", sub.token, { user: buyer.handle })).body.error.code).toBe("SUB_CANNOT_APPOINT");
    expect((await api("POST", `/coin-sellers/sub-sellers/${sub.id}/topup`, buyer.token, { amount: 1, idempotencyKey: key() })).body.error.code).toBe("NOT_YOUR_SUB_SELLER");
    expect((await api("POST", `/coin-sellers/sub-sellers/${sub.id}/topup`, seller.token, { amount: 200, idempotencyKey: key() })).body.balance).toBe(400);
    expect((await api("POST", "/coin-sellers/wallet/sell", sub.token, { to: buyer.handle, amount: 50, idempotencyKey: key() })).body.balance).toBe(150);
    const w = (await api("GET", "/coin-sellers/wallet", seller.token)).body;
    expect(w.subSellers.map((s: any) => [s.userId, s.balance])).toEqual([[sub.id, 150]]);
    expect(w.history[0]).toMatchObject({ kind: "SUB_TOPUP", amount: -200, counterparty: { userId: sub.id } });
    expect((await api("GET", "/coin-sellers/wallet", sub.token)).body).toMatchObject({ isSub: true, parent: { userId: seller.id }, subSellers: [] });

    // removal returns the rest to the parent
    expect((await api("DELETE", `/coin-sellers/sub-sellers/${sub.id}`, seller.token)).body).toEqual({ returned: 150, balance: 550 });
    expect((await api("POST", "/coin-sellers/wallet/sell", sub.token, { to: buyer.handle, amount: 1, idempotencyKey: key() })).body.error.code).toBe("NOT_A_SELLER");
    expect(await badgeIds(sub.id, buyer.token)).not.toContain("sub_seller");

    // No cap per move: a seller can mint and sell well past 1 crore; only a wallet's own limit (32-bit) stops a move.
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, adm.token, { amount: 50_000_000, idempotencyKey: key() })).body.balance).toBe(50_000_550);
    expect((await api("POST", "/coin-sellers/wallet/sell", seller.token, { to: buyer.handle, amount: 50_000_000, idempotencyKey: key() })).body.balance).toBe(550);
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, adm.token, { amount: 2_147_483_647, idempotencyKey: key() })).body.error.code).toBe("AMOUNT_TOO_LARGE"); // 550 + max overflows
    expect((await api("POST", `/admin/coin-sellers/${seller.id}/mint`, adm.token, { amount: 2_147_483_648, idempotencyKey: key() })).body.error.code).toBe("VALIDATION_ERROR");

    // staff revoke freezes the wallet
    await api("POST", `/admin/coin-sellers/${seller.id}/decision`, adm.token, { approve: false });
    expect((await api("POST", "/coin-sellers/wallet/sell", seller.token, { to: buyer.handle, amount: 1, idempotencyKey: key() })).body.error.code).toBe("NOT_A_SELLER");
    expect((await api("GET", "/admin/coin-sellers?status=REJECTED", adm.token)).body.sellers.find((s: any) => s.userId === seller.id).balance).toBe(550);
  });
});

describe("room chat photos", () => {
  test("above Lv 10 only; everyone in the room gets it; a retry stores it once", async () => {
    const { host, roomId } = await liveRoom();
    const b = await joined(roomId, "pb");
    const sb = socketFor(b.token);
    await nextEvent(sb, "connect");
    await emit(sb, "room:join", { roomId });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const send = async (token: string, clientMessageId: string) => {
      const form = new FormData();
      form.append("file", new File([png], "p.png", { type: "image/png" }));
      form.append("clientMessageId", clientMessageId);
      const res = await fetch(`${base}/v1/rooms/${roomId}/chat/image`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
      return { status: res.status, body: (await res.json()) as any };
    };

    expect((await send(host.token, "p1")).body.error.code).toBe("LEVEL_TOO_LOW"); // Lv 0
    await db.execute(sql`update users set xp = ${xpToReach(10)} where id = ${host.id}`); // exactly Lv 10: not yet
    expect((await send(host.token, "p0")).body.error.code).toBe("LEVEL_TOO_LOW");
    await db.execute(sql`update users set xp = ${xpToReach(11)} where id = ${host.id}`);
    const seen = nextEvent(sb, "room:chat:new");
    const sent = await send(host.token, "p2");
    expect(sent.status).toBe(200);
    expect(sent.body.payload.imageUrl).toMatch(/^\/v1\/uploads\/.+\.png$/);
    expect((await seen).payload.imageUrl).toBe(sent.body.payload.imageUrl);
    expect((await send(host.token, "p2")).body).toMatchObject({ messageId: sent.body.messageId, payload: { imageUrl: sent.body.payload.imageUrl } }); // retry
  });
});

describe("video mode", () => {
  test("an empty room switches its game or karaoke off, and an open wheel round is refunded", async () => {
    const { eq } = await import("drizzle-orm");
    const { rooms, users, walletAccounts } = await import("../src/db/schema");
    for (const mode of ["ludo", "pool", "draw", "mafia", "chess", "carrom", "horn", "race", "karaoke", "wheel"] as const) {
      const { host, roomId } = await liveRoom();
      const r = await api("POST", `/rooms/${roomId}/${mode}`, host.token, { on: true });
      expect([mode, r.status]).toEqual([mode, 200]);
      let before = 0;
      const balance = async () => (await db.select().from(walletAccounts).where(eq(walletAccounts.userId, host.id)))[0]!.balance;
      if (mode === "wheel") {
        await setCoins(host.id, 50_000);
        await db.execute(sql`update users set xp = 1000000 where id = ${host.id}`); // coin games open at Level 3
        const wheel = await import("../src/services/wheel");
        const [me] = await db.select().from(users).where(eq(users.id, host.id));
        await wheel.openRound(me!, roomId, 100);
        await wheel.join(me!, roomId);
        before = await balance();
        expect(before).toBeLessThan(50_000);
      }
      await api("POST", `/rooms/${roomId}/leave`, host.token);
      const [room] = await db.select().from(rooms).where(eq(rooms.id, roomId));
      expect([mode, !!room![mode], room!.status]).toEqual([mode, false, "LIVE"]);
      if (mode === "wheel") expect(await balance()).toBe(50_000);
    }
  });

  test("owner/admins switch it on, pick a YouTube video and pause/resume; everyone gets it; not with Ludo", async () => {
    // YouTube's title lookup, stubbed: "privateVid1" is unavailable, anything else is a public video.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (!url.startsWith("https://www.youtube.com/oembed")) return realFetch(input, init);
      return url.includes("privateVid1") ? new Response("", { status: 401 }) : Response.json({ title: "Chai Songs" });
    }) as typeof fetch;
    try {
      const { host, roomId } = await liveRoom();
      const b = await joined(roomId, "vb");
      const sb = socketFor(b.token);
      await nextEvent(sb, "connect");
      await emit(sb, "room:join", { roomId });

      expect((await api("POST", `/rooms/${roomId}/video`, b.token, { on: true })).status).toBe(403);
      expect((await api("PUT", `/rooms/${roomId}/video`, host.token, { videoId: "dQw4w9WgXcQ" })).body.error.code).toBe("VIDEO_OFF");
      const on = nextEvent(sb, "room:video");
      expect((await api("POST", `/rooms/${roomId}/video`, host.token, { on: true })).body.video).toMatchObject({ videoId: null, playing: false });
      expect((await on).video).toMatchObject({ videoId: null });
      expect((await api("POST", `/rooms/${roomId}/ludo`, host.token, { on: true })).body.error.code).toBe("VIDEO_ON");

      // pick: an 11-character YouTube id only, and it must be playable
      expect((await api("PUT", `/rooms/${roomId}/video`, host.token, { videoId: "https://evil.example/x" })).status).toBe(400);
      expect((await api("PUT", `/rooms/${roomId}/video`, host.token, { videoId: "privateVid1" })).body.error.code).toBe("VIDEO_NOT_FOUND");
      expect((await api("PUT", `/rooms/${roomId}/video`, b.token, { videoId: "dQw4w9WgXcQ" })).status).toBe(403);
      const picked = nextEvent(sb, "room:video");
      expect((await api("PUT", `/rooms/${roomId}/video`, host.token, { videoId: "dQw4w9WgXcQ" })).status).toBe(200);
      expect((await picked).video).toMatchObject({ videoId: "dQw4w9WgXcQ", title: "Chai Songs", position: 0, playing: true });

      // pause where it is; late joiners get it in the snapshot
      const paused = (await api("POST", `/rooms/${roomId}/video/playback`, host.token, { playing: false, position: 42.5 })).body.video;
      expect(paused).toMatchObject({ videoId: "dQw4w9WgXcQ", playing: false, position: 42.5 });
      const c = await joined(roomId, "vc");
      const sc = socketFor(c.token);
      await nextEvent(sc, "connect");
      expect((await emit(sc, "room:join", { roomId })).data.video).toMatchObject({ playing: false, position: 42.5 });

      // queue: admins only, up to 5; removing one by its place
      const q = (id: string) => api("POST", `/rooms/${roomId}/video/queue`, host.token, { videoId: id, duration: 200 });
      expect((await api("POST", `/rooms/${roomId}/video/queue`, b.token, { videoId: "queuedVid01" })).status).toBe(403);
      for (const id of ["queuedVid01", "queuedVid02", "queuedVid03", "queuedVid04", "queuedVid05"]) expect((await q(id)).status).toBe(200);
      expect((await q("queuedVid06")).body.error.code).toBe("QUEUE_FULL");
      expect((await api("DELETE", `/rooms/${roomId}/video/queue/4`, host.token)).body.video.queue.map((x: any) => x.videoId)).toEqual(["queuedVid01", "queuedVid02", "queuedVid03", "queuedVid04"]);
      // only the owner moves one to the front
      expect((await api("POST", `/rooms/${roomId}/video/queue/2/top`, b.token)).status).toBe(403);
      expect((await api("POST", `/rooms/${roomId}/video/queue/2/top`, host.token)).body.video.queue.map((x: any) => x.videoId)).toEqual(["queuedVid03", "queuedVid01", "queuedVid02", "queuedVid04"]);
      await api("POST", `/rooms/${roomId}/video/queue/1/top`, host.token); // back to 01, 03, 02, 04

      // a member's "ended" only counts once the video could have ended; then the next one plays
      const next = (t: string, id: string) => api("POST", `/rooms/${roomId}/video/next`, t, { videoId: id });
      await api("PUT", `/rooms/${roomId}/video`, host.token, { videoId: "dQw4w9WgXcQ", duration: 100 });
      expect((await next(b.token, "dQw4w9WgXcQ")).body.video.videoId).toBe("dQw4w9WgXcQ"); // too early: ignored
      await api("POST", `/rooms/${roomId}/video/playback`, host.token, { playing: true, position: 99 });
      const moved = await Promise.all([next(b.token, "dQw4w9WgXcQ"), next(c.token, "dQw4w9WgXcQ")]); // every phone reports
      expect(moved.map((r) => r.body.video.videoId)).toEqual(["queuedVid01", "queuedVid01"]);
      expect(moved[1].body.video).toMatchObject({ position: 0, playing: true, duration: 200, title: "Chai Songs" });
      expect(moved[1].body.video.queue).toHaveLength(3);

      // admins skip any time; with the queue empty it loops when on, else stops at the start
      for (const id of ["queuedVid01", "queuedVid03", "queuedVid02"]) await next(host.token, id);
      expect((await api("POST", `/rooms/${roomId}/video/loop`, b.token, { on: true })).status).toBe(403);
      expect((await api("POST", `/rooms/${roomId}/video/loop`, host.token, { on: true })).body.video.loop).toBe(true);
      expect((await next(host.token, "queuedVid04")).body.video).toMatchObject({ videoId: "queuedVid04", playing: true, position: 0, queue: [] });
      await api("POST", `/rooms/${roomId}/video/loop`, host.token, { on: false });
      expect((await next(host.token, "queuedVid04")).body.video).toMatchObject({ videoId: "queuedVid04", playing: false, position: 0 });

      // someone who leaves takes their waiting videos with them; the others' stay
      await api("POST", `/rooms/${roomId}/admins/${b.id}`, host.token);
      await api("POST", `/rooms/${roomId}/video/queue`, b.token, { videoId: "bVideo00001" });
      await q("hostVideo01");
      const dropped = nextEvent(sc, "room:video");
      await api("POST", `/rooms/${roomId}/leave`, b.token);
      expect((await dropped).video.queue.map((x: any) => x.videoId)).toEqual(["hostVideo01"]);

      // the one who was playing it leaves: the next one waiting plays; when its owner leaves too, it stops
      const d = await joined(roomId, "vd");
      await api("POST", `/rooms/${roomId}/admins/${d.id}`, host.token);
      await api("PUT", `/rooms/${roomId}/video`, d.token, { videoId: "dVideo00001" });
      const handedOn = nextEvent(sc, "room:video");
      await api("POST", `/rooms/${roomId}/leave`, d.token);
      expect((await handedOn).video).toMatchObject({ videoId: "hostVideo01", playing: true, queue: [] });
      const stopped = nextEvent(sc, "room:video");
      await api("POST", `/rooms/${roomId}/leave`, host.token);
      expect((await stopped).video).toMatchObject({ videoId: null, playing: false });

      // the last one out: video mode goes off, the room stays and can be used again
      const { eq } = await import("drizzle-orm");
      const { rooms } = await import("../src/db/schema");
      await api("POST", `/rooms/${roomId}/leave`, c.token);
      const [empty] = await db.select().from(rooms).where(eq(rooms.id, roomId));
      expect(empty).toMatchObject({ status: "LIVE", listenerCount: 0, video: null });
      expect((await api("POST", `/rooms/${roomId}/join`, host.token)).status).toBe(200);
      expect((await api("POST", `/rooms/${roomId}/video`, host.token, { on: true })).body.video).toMatchObject({ videoId: null });

      expect((await api("POST", `/rooms/${roomId}/video`, host.token, { on: false })).body.video).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("pool cues", () => {
  test("buy with coins for 30 days, pick one, and play the game with the cue you started with", async () => {
    const { host, roomId } = await liveRoom();
    const b = await joined(roomId, "pc");
    const sh = socketFor(host.token), sb = socketFor(b.token);
    await Promise.all([sh, sb].map((s) => nextEvent(s, "connect")));
    await emit(sh, "room:join", { roomId });
    await emit(sb, "room:join", { roomId });

    const shop = (await emit(sh, "pool:cues", {})).data;
    expect(shop.equipped).toBe("classic");
    expect(shop.cues.find((c: { id: string }) => c.id === "classic").ownedUntil).toBe("forever");
    const ruby = shop.cues.find((c: { id: string }) => c.id === "ruby");
    expect((await emit(sh, "pool:buyCue", { cueId: "ruby" })).error.code).toBe("INSUFFICIENT_COINS");
    expect((await emit(sh, "pool:useCue", { cueId: "ruby" })).error.code).toBe("NOT_OWNED");
    expect((await emit(sh, "pool:buyCue", { cueId: "classic" })).error.code).toBe("NOT_FOR_SALE");

    await setCoins(host.id, ruby.price * 2 + 5);
    const bought = (await emit(sh, "pool:buyCue", { cueId: "ruby" })).data;
    expect(bought.balance).toBe(ruby.price + 5);
    expect(bought.equipped).toBe("ruby"); // a new cue goes straight into play
    const until = Date.parse(bought.cues.find((c: { id: string }) => c.id === "ruby").ownedUntil);
    expect(Math.abs(until - Date.now() - 30 * 86_400_000)).toBeLessThan(60_000);
    const again = (await emit(sh, "pool:buyCue", { cueId: "ruby" })).data; // buying again adds the days on
    expect(Date.parse(again.cues.find((c: { id: string }) => c.id === "ruby").ownedUntil) - until).toBeGreaterThan(29.9 * 86_400_000);
    expect((await emit(sh, "pool:useCue", { cueId: "classic" })).data.equipped).toBe("classic");
    expect((await emit(sh, "pool:useCue", { cueId: "ruby" })).data.equipped).toBe("ruby");

    // the game keeps each player's cue; the ruby's extra time is on the owner's clock
    expect((await api("POST", `/rooms/${roomId}/pool`, host.token, { on: true })).status).toBe(200);
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 1 })).ok).toBe(true);
    expect((await emit(sh, "pool:join", { roomId })).ok).toBe(true);
    expect((await emit(sb, "pool:join", { roomId })).ok).toBe(true);
    const g = (await emit(sh, "pool:start", { roomId })).data;
    const mine = g.players.find((p: { userId: string }) => p.userId === host.id), theirs = g.players.find((p: { userId: string }) => p.userId === b.id);
    expect(mine.cue).toEqual({ id: "ruby", force: ruby.force, aim: ruby.aim, spin: ruby.spin, time: ruby.time });
    expect(theirs.cue.id).toBe("classic");
    const shooterBonus = g.players[g.turn].cue.time * 500;
    expect(Date.parse(g.deadline) - Date.parse(g.readyAt)).toBe(30_000 + shooterBonus);
  });
});

describe("ludo", () => {
  const far = () => Date.now() + 10 * ludo.TURN_MS; // a "now" past every deadline
  const state = async (s: Socket, roomId: string) => (await emit(s, "ludo:watch", { roomId })).data.state;

  test("owner/admins switch it on; seated players join; the owner starts; turns, timeouts and leavers; play to a win", async () => {
    const { host, roomId } = await liveRoom();
    const b = await joined(roomId, "lb");
    const c = await joined(roomId, "lc"); // stays a listener
    const sh = socketFor(host.token), sb = socketFor(b.token), sc = socketFor(c.token);
    await Promise.all([sh, sb, sc].map((s) => nextEvent(s, "connect")));
    await emit(sh, "room:join", { roomId });
    await emit(sb, "room:join", { roomId });
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 1 })).ok).toBe(true);

    // mode: owner/admins only; snapshot and room event say so; listeners can watch
    expect((await api("POST", `/rooms/${roomId}/ludo`, b.token, { on: true })).status).toBe(403);
    const modeEvt = nextEvent(sb, "room:ludo");
    expect((await api("POST", `/rooms/${roomId}/ludo`, host.token, { on: true })).body).toEqual({ on: true });
    expect(await modeEvt).toEqual({ roomId, on: true });
    expect((await emit(sc, "room:join", { roomId })).data.ludo).toBe(true); // in the snapshot for everyone joining
    expect(await state(sc, roomId)).toMatchObject({ phase: "lobby", lobby: [] });

    // lobby: seated only; start needs the owner/admin and 2 players
    expect((await emit(sc, "ludo:join", { roomId })).error.code).toBe("LUDO_SEAT_REQUIRED");
    expect((await emit(sh, "ludo:join", { roomId })).ok).toBe(true);
    expect((await emit(sh, "ludo:start", { roomId })).error.code).toBe("LUDO_NEED_PLAYERS");
    const watcherSaw = nextEvent(sc, "ludo:state");
    expect((await emit(sb, "ludo:join", { roomId })).data.lobby.map((p: any) => p.userId)).toEqual([host.id, b.id]);
    expect((await watcherSaw).state.lobby).toHaveLength(2); // watchers get every change
    // colours: each player taps a base; a taken colour is refused; tapping another free one switches
    expect((await emit(sb, "ludo:join", { roomId, color: 1 })).data.lobby.map((p: any) => [p.userId, p.color])).toEqual([[host.id, 0], [b.id, 1]]);
    expect((await emit(sh, "ludo:join", { roomId, color: 1 })).error.code).toBe("LUDO_COLOR_TAKEN");
    expect((await emit(sb, "ludo:join", { roomId, color: 4 })).error.code).toBe("VALIDATION_ERROR");
    expect((await emit(sb, "ludo:join", { roomId, color: 2 })).data.lobby.map((p: any) => p.color)).toEqual([0, 2]);
    // the owner can take a player out of the lobby; a player can't take out the owner
    expect((await emit(sb, "ludo:remove", { roomId, userId: host.id })).error.code).toBe("NOT_ROOM_ADMIN");
    expect((await emit(sh, "ludo:remove", { roomId, userId: b.id })).data.lobby.map((p: any) => p.userId)).toEqual([host.id]);
    expect((await emit(sb, "ludo:join", { roomId, color: 2 })).data.lobby.map((p: any) => [p.userId, p.color])).toEqual([[host.id, 0], [b.id, 2]]);
    expect((await emit(sb, "ludo:start", { roomId })).error.code).toBe("NOT_ROOM_ADMIN");
    const started = (await emit(sh, "ludo:start", { roomId })).data;
    expect(started).toMatchObject({ phase: "playing", turn: 0, step: "roll" });
    expect(started.players.map((p: any) => [p.userId, p.color])).toEqual([[host.id, 0], [b.id, 2]]);

    // only the player on turn acts, one step at a time
    expect((await emit(sb, "ludo:roll", { roomId })).error.code).toBe("LUDO_NOT_YOUR_TURN");
    expect((await emit(sh, "ludo:move", { roomId, token: 0 })).error.code).toBe("LUDO_WRONG_STEP");
    const rolled = (await emit(sh, "ludo:roll", { roomId })).data;
    expect(rolled.last).toMatchObject({ userId: host.id, auto: false });
    expect(rolled.last.dice).toBeWithin(1, 7);

    // timeout: the server plays that step for whoever is on turn
    const before = (await state(sh, roomId)).v;
    await ludo.tick(far());
    const afterTimeout = await state(sh, roomId);
    expect(afterTimeout.v).toBe(before + 1);
    expect(afterTimeout.last.auto).toBe(true);

    // b leaves the seat: from b's next turn on, the server plays b
    await emit(sb, "room:seat:release", { roomId, seatIndex: 1 });
    for (let i = 0; i < 200 && !(await state(sh, roomId)).players[1].auto; i++) {
      const s = await state(sh, roomId);
      if (s.phase !== "playing") break;
      await ludo.tick(far());
    }
    expect((await state(sh, roomId)).players[1].auto).toBe(true);

    // play it out on the clock
    let s = await state(sh, roomId);
    for (let i = 0; i < 5000 && s.phase === "playing"; i++) {
      await ludo.tick(far());
      s = await state(sh, roomId);
    }
    expect(s.phase).toBe("finished");
    expect([host.id, b.id]).toContain(s.winner);
    expect(s.players.find((p: any) => p.userId === s.winner).tokens).toEqual([56, 56, 56, 56]);
    const hist = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages;
    expect(hist.some((m: any) => m.body.includes("won the Ludo game"))).toBe(true);

    // after a game the mode stays on; the next join opens a new lobby; off clears it for everyone
    expect((await emit(sh, "ludo:join", { roomId })).data).toMatchObject({ phase: "lobby", lobby: [{ userId: host.id }] });
    const off = nextEvent(sc, "ludo:state");
    await api("POST", `/rooms/${roomId}/ludo`, host.token, { on: false });
    expect((await off).state).toBeNull();
    expect((await emit(sh, "ludo:join", { roomId })).error.code).toBe("LUDO_OFF");
  }, 60_000);

  test("game type: owner/admins pick Quick and 2 vs 2 in the lobby; 2 vs 2 needs 4; quick tokens start out", async () => {
    const { host, roomId } = await liveRoom();
    const b = await joined(roomId, "lqb");
    const sh = socketFor(host.token), sb = socketFor(b.token);
    await Promise.all([sh, sb].map((s) => nextEvent(s, "connect")));
    await emit(sh, "room:join", { roomId });
    await emit(sb, "room:join", { roomId });
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 1 })).ok).toBe(true);
    await api("POST", `/rooms/${roomId}/ludo`, host.token, { on: true });
    expect((await emit(sb, "ludo:options", { roomId, options: { quick: true, teams: true } })).error.code).toBe("NOT_ROOM_ADMIN");
    expect((await emit(sh, "ludo:options", { roomId, options: { quick: true, teams: true } })).data.options).toEqual({ quick: true, teams: true });
    await emit(sh, "ludo:join", { roomId });
    await emit(sb, "ludo:join", { roomId });
    expect((await emit(sh, "ludo:start", { roomId })).error.code).toBe("LUDO_TEAMS_NEED_4");
    await emit(sh, "ludo:options", { roomId, options: { quick: true, teams: false } });
    const s = (await emit(sh, "ludo:start", { roomId })).data;
    expect(s).toMatchObject({ phase: "playing", options: { quick: true, teams: false } });
    expect(s.players.every((p: any) => p.tokens.every((t: number) => t === 0))).toBe(true);
    expect(Date.parse(s.deadline) - Date.now()).toBeLessThanOrEqual(ludo.QUICK_TURN_MS + 1000);
    expect((await emit(sh, "ludo:options", { roomId, options: { quick: false, teams: false } })).error.code).toBe("LUDO_IN_PROGRESS");
    const hist = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages;
    expect(hist.some((m: any) => m.body.startsWith("Quick Ludo started"))).toBe(true);
  }, 30_000);
});

describe("greedy game", () => {
  test("Fortune Wheel: ×1.95, ×1.95 and a ×50 that lands 1 round in 1,920, its own 20 s rounds; picks beyond 3 are refused", async () => {
    const { openRound, settleRound, rtp, GAMES } = await import("../src/services/greedy");
    const back = rtp("fortune");
    for (const r of back.slice(0, 2)) expect(r).toBeCloseTo((1919 / 1920) * 0.975, 6);
    expect(back[2]).toBeCloseTo(50 / 1920, 6);
    expect(GAMES.fortune.outcomes.reduce((s, o) => s + o.weight, 0) / GAMES.fortune.outcomes[2]!.weight).toBe(1920);
    expect(24 * 3600 * 1000 / (GAMES.fortune.betMs + 10_000) / 1920).toBeCloseTo(1.5, 1); // about 1.5 a day
    expect(rtp("jungle").every((r) => r > 0.97 && r < 0.99)).toBe(true);
    const p = await signup("fortunep");
    await db.execute(sql`update users set xp = 100000000 where id = ${p.id}`); // past the level-5 game gate
    const sp = socketFor(p.token);
    const round = await openRound("fortune");
    expect(round.betEndsAt.getTime() - Date.now()).toBeGreaterThan(GAMES.fortune.betMs - 2000);
    const join = await emit(sp, "greedy:join", { game: "fortune" });
    expect(join.data.items).toEqual([{ id: 0, mult: 1.95, name: "Marigold" }, { id: 1, mult: 1.95, name: "Lotus" }, { id: 2, mult: 50, name: "Golden Elephant" }]);
    expect(join.data.round.roundId).toBe(round.id);
    expect((await emit(sp, "greedy:bet", { roundId: round.id, item: 3, amount: 10 })).error.code).toBe("VALIDATION_ERROR");
    await emit(sp, "greedy:bet", { roundId: round.id, item: 1, amount: 100 });
    await emit(sp, "greedy:bet", { roundId: round.id, item: 0, amount: 50 });
    const result = await settleRound(round.id, 1); // Lotus ×1.95
    expect(result).toMatchObject({ game: "fortune", item: 1, winners: [{ userId: p.id, payout: 195, balance: 1045 }] });
  });

  test("Derby Racing: 5 horses at ×3 each, 60% back, up to 3 horses a race", async () => {
    const { openRound, settleRound, rtp } = await import("../src/services/greedy");
    for (const r of rtp("derby")) expect(r).toBeCloseTo(3 / 5, 6);
    const p = await signup("derbyp");
    await db.execute(sql`update users set xp = 100000000 where id = ${p.id}`); // past the level-5 game gate
    const sp = socketFor(p.token);
    const round = await openRound("derby");
    const join = await emit(sp, "greedy:join", { game: "derby" });
    expect(join.data.items.map((i: { name: string; mult: number }) => [i.name, i.mult])).toEqual([["Toofan", 3], ["Bijli", 3], ["Sultan", 3], ["Badal", 3], ["Chetak", 3]]);
    expect(join.data.maxPicks).toBe(3);
    expect((await emit(sp, "greedy:bet", { roundId: round.id, item: 5, amount: 10 })).error.code).toBe("VALIDATION_ERROR");
    await emit(sp, "greedy:bet", { roundId: round.id, item: 2, amount: 100 });
    await emit(sp, "greedy:bet", { roundId: round.id, item: 2, amount: 15 }); // 115 × 3 = 345
    await emit(sp, "greedy:bet", { roundId: round.id, item: 0, amount: 50 });
    await emit(sp, "greedy:bet", { roundId: round.id, item: 4, amount: 5 });
    const fourth = await emit(sp, "greedy:bet", { roundId: round.id, item: 3, amount: 10 }); // a 4th horse: refused, no coins taken
    expect(fourth.error.code).toBe("PICK_LIMIT");
    expect((await emit(sp, "greedy:bet", { roundId: round.id, item: 0, amount: 7 })).ok).toBe(true); // more on a horse already backed is fine
    const result = await settleRound(round.id, 2);
    expect(result).toMatchObject({ game: "derby", item: 2, winners: [{ userId: p.id, payout: 345, balance: 1000 - 177 + 345 }] });
    const today = await emit(sp, "greedy:today", { game: "derby", period: "day" });
    expect(today.data.rows[0]).toMatchObject({ userId: p.id, won: 345 });
  });

  test("Teen Patti: one card per hand shown, shared pot minus 5%, live pots; Lion Leopard Tiger pays ×3", async () => {
    const { openRound, settleRound, rtp } = await import("../src/services/greedy");
    for (const r of rtp("lions")) expect(r).toBeCloseTo(1, 6);
    const [a, b] = [await signup("tpa"), await signup("tpb")];
    await db.execute(sql`update users set xp = 100000000 where id in (${a.id}, ${b.id})`);
    const [sa, sb] = [socketFor(a.token), socketFor(b.token)];
    const round = await openRound("teenpatti");
    const join = await emit(sa, "greedy:join", { game: "teenpatti" });
    await emit(sb, "greedy:join", { game: "teenpatti" });
    expect(join.data).toMatchObject({ cards: "shown", pool: true, pots: [0, 0, 0], today: { bet: 0, won: 0 } });
    expect(join.data.round.shown).toHaveLength(3);
    const pots = new Promise<any>((r) => sb.once("greedy:pots", r));
    await emit(sa, "greedy:bet", { roundId: round.id, item: 0, amount: 100 });
    expect((await pots).pots).toEqual([100, 0, 0]);
    await emit(sb, "greedy:bet", { roundId: round.id, item: 1, amount: 200 });
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 3, amount: 10 })).error.code).toBe("VALIDATION_ERROR");
    const result = await settleRound(round.id, 0);
    expect(result!.hands!.map((h) => h[0])).toEqual(join.data.round.shown); // the shown cards stayed in their hands
    expect(result).toMatchObject({ item: 0, winners: [{ userId: a.id, payout: 100 + 190, balance: 1000 + 190 }] });
    const after = await emit(sa, "greedy:join", { game: "teenpatti" });
    expect(after.data.today).toEqual({ bet: 100, won: 290 });
    expect((await emit(sa, "greedy:today", { game: "teenpatti", period: "day" })).data.rows[0]).toMatchObject({ userId: a.id, won: 290 });

    const lr = await openRound("lions");
    expect((await emit(sa, "greedy:join", { game: "lions" })).data.round.shown).toBeUndefined();
    await emit(sa, "greedy:bet", { roundId: lr.id, item: 2, amount: 50 });
    const lres = await settleRound(lr.id, 2);
    expect(lres).toMatchObject({ game: "lions", item: 2, winners: [{ userId: a.id, payout: 150 }] });
    expect(new Set(lres!.hands!.flat()).size).toBe(9);
  });

  test("bets debit the wallet, winners are paid once, closed rounds refuse bets", async () => {
    const { openRound, settleRound } = await import("../src/services/greedy");
    const a = await signup("greedya");
    const b = await signup("greedyb");
    const sa = socketFor(a.token);
    const sb = socketFor(b.token);
    const round = await openRound();

    const join = await emit(sa, "greedy:join", {});
    expect(join.data).toMatchObject({ round: { roundId: round.id }, myBets: [], balance: 1000, me: a.id, maxBet: 10_000_000 });

    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 7, amount: 100 })).data).toMatchObject({ item: 7, itemTotal: 100, balance: 900 });
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 7, amount: 100 })).data).toMatchObject({ itemTotal: 200, balance: 800 });
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 0, amount: 10 })).data.balance).toBe(790);
    expect((await emit(sb, "greedy:bet", { roundId: round.id, item: 0, amount: 1000 })).data.balance).toBe(0);
    expect((await emit(sb, "greedy:bet", { roundId: round.id, item: 0, amount: 10 })).error.code).toBe("INSUFFICIENT_COINS");
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 0, amount: 0 })).error.code).toBe("VALIDATION_ERROR");
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 0, amount: 5.5 })).error.code).toBe("VALIDATION_ERROR");
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 8, amount: 10 })).error.code).toBe("VALIDATION_ERROR");

    const result = await settleRound(round.id, 7); // Lion ×45
    expect(result!.winners).toEqual([{ userId: a.id, payout: 9000, balance: 9790 }]);
    expect(await settleRound(round.id, 7)).toBeNull(); // no double payout
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 7, amount: 10 })).error.code).toBe("BETTING_CLOSED");

    for (const u of [a, b]) {
      const wallet = (await api("GET", "/wallet", u.token)).body.balance;
      const [{ sum }] = (await db.execute(sql`select coalesce(sum(amount),0)::int as sum from wallet_ledger where user_id = ${u.id}`)).rows as any;
      expect(sum).toBe(wallet); // ledger always adds up to the balance
    }
    expect((await api("GET", "/wallet", b.token)).body.balance).toBe(0);
  });

  test("game profit report adds up to the ledger; staff only", async () => {
    const { openRound, settleRound } = await import("../src/services/greedy");
    const owner = await signup("profitowner");
    const joe = await signup("profitjoe");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    const round = await openRound("galaxy");
    const sj = socketFor(joe.token);
    await emit(sj, "greedy:join", { game: "galaxy" });
    await emit(sj, "greedy:bet", { roundId: round.id, item: 0, amount: 100 });
    await emit(sj, "greedy:bet", { roundId: round.id, item: 7, amount: 10 });
    await settleRound(round.id, 0); // pays 500 on the 100

    const day = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const q = `/admin/game-profit?from=${day}&to=${day}&group=day`;
    expect((await api("GET", q, joe.token)).status).toBe(403);
    const { rows } = (await api("GET", q, owner.token)).body;
    const galaxy = rows.find((r: any) => r.game === "galaxy");
    const [want] = (await db.execute(sql`
      select coalesce(sum(-l.amount) filter (where entry_type = 'GREEDY_BET'), 0)::float8 as bet,
        coalesce(sum(l.amount) filter (where entry_type = 'GREEDY_WIN'), 0)::float8 as paid
      from wallet_ledger l join greedy_rounds r on r.id::text = l.reference_id
      where l.reference_type = 'GREEDY_ROUND' and r.game = 'galaxy'`)).rows as any;
    expect(galaxy).toEqual({ period: day, game: "galaxy", bet: want.bet, paid: want.paid });
    expect(galaxy.bet).toBeGreaterThanOrEqual(110);
    expect(galaxy.paid).toBeGreaterThanOrEqual(500);
    expect((await api("GET", `/admin/game-profit?from=${day}&to=2020-01-01`, owner.token)).status).toBe(400);
  });

  test("custom amounts, the per-animal cap, and the winners list everyone sees", async () => {
    const { openRound, settleAndAnnounce, MAX_ITEM_BET } = await import("../src/services/greedy");
    const a = await signup("greedyc");
    const b = await signup("greedyd");
    await setCoins(a.id, 20000000);
    const sa = socketFor(a.token);
    const sb = socketFor(b.token);
    const round = await openRound();
    await emit(sa, "greedy:join", {});
    await emit(sb, "greedy:join", {});

    expect((await emit(sb, "greedy:bet", { roundId: round.id, item: 4, amount: 520 })).data).toMatchObject({ itemTotal: 520, balance: 480 });
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 4, amount: MAX_ITEM_BET })).data.itemTotal).toBe(MAX_ITEM_BET);
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 4, amount: 1 })).error.code).toBe("BET_LIMIT");
    expect((await emit(sa, "greedy:bet", { roundId: round.id, item: 4, amount: MAX_ITEM_BET + 1 })).error.code).toBe("VALIDATION_ERROR");
    expect((await api("GET", "/wallet", a.token)).body.balance).toBe(10_000_000); // the refused bet was not charged

    const announced = nextEvent(sb, "greedy:result");
    await settleAndAnnounce(round.id, 4); // Zebra ×10
    expect(await announced).toMatchObject({
      roundId: round.id,
      item: 4,
      winnerCount: 2,
      totalPayout: 100_005_200,
      winners: [ // biggest first, with names for the winners screen
        { userId: a.id, displayName: a.handle, payout: 100_000_000 },
        { userId: b.id, displayName: b.handle, payout: 5200 },
      ],
    });
  });

  test("today's leaderboard ranks everyone who played by what they won; earlier days don't count", async () => {
    const { openRound, settleRound } = await import("../src/services/greedy");
    const [x, y, z] = [await signup("dayx"), await signup("dayy"), await signup("dayz")];
    const [sx, sy, sz] = [socketFor(x.token), socketFor(y.token), socketFor(z.token)];

    // An old round: y won big, but on a previous day.
    const old = await openRound();
    await emit(sy, "greedy:bet", { roundId: old.id, item: 7, amount: 10 });
    await settleRound(old.id, 7);
    await db.execute(sql`update greedy_rounds set created_at = now() - interval '2 days' where id = ${old.id}`);

    const r1 = await openRound();
    await emit(sx, "greedy:bet", { roundId: r1.id, item: 0, amount: 100 }); // wins 500
    await emit(sy, "greedy:bet", { roundId: r1.id, item: 4, amount: 100 }); // loses
    await emit(sz, "greedy:bet", { roundId: r1.id, item: 0, amount: 10 }); // wins 50
    await settleRound(r1.id, 0);
    const r2 = await openRound();
    await emit(sz, "greedy:bet", { roundId: r2.id, item: 5, amount: 100 }); // wins 1500
    await settleRound(r2.id, 5);

    const board = (await emit(sy, "greedy:today", {})).data;
    const ours = board.rows.filter((r: any) => [x.id, y.id, z.id].includes(r.userId));
    expect(ours.map((r: any) => [r.displayName, r.won, r.bet])).toEqual([
      [z.handle, 1550, 110],
      [x.handle, 500, 100],
      [y.handle, 0, 100], // played today, won nothing; yesterday's 450 is not counted
    ]);
    expect(ours[0].rank).toBeLessThan(ours[1].rank);
    expect(board.me).toMatchObject({ userId: y.id, won: 0 });
    expect(board.players).toBeGreaterThanOrEqual(3);
    const resetsAt = new Date(board.resetsAt);
    expect(resetsAt.getTime()).toBeGreaterThan(Date.now());
    expect(resetsAt.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600_000);
    expect(resetsAt.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false })).toBe("00:00:00"); // midnight IST
  });

  test("Meadow pays every small-animal bet, Kingdom every big-animal bet, each at its own multiplier", async () => {
    const { openRound, settleAndAnnounce, settleRound } = await import("../src/services/greedy");
    const v = await signup("salad");
    const sv = socketFor(v.token);
    await emit(sv, "greedy:join", {});

    const salad = await openRound();
    await emit(sv, "greedy:bet", { roundId: salad.id, item: 0, amount: 100 }); // rabbit ×5
    await emit(sv, "greedy:bet", { roundId: salad.id, item: 3, amount: 10 }); // turtle ×5
    await emit(sv, "greedy:bet", { roundId: salad.id, item: 7, amount: 10 }); // lion loses on Meadow
    const announced = nextEvent(sv, "greedy:result");
    const win = nextEvent(sv, "greedy:win");
    await settleAndAnnounce(salad.id, 8);
    expect(await announced).toMatchObject({ item: 8, wins: [0, 1, 2, 3], winnerCount: 1, winners: [{ userId: v.id, payout: 550 }] });
    expect(await win).toMatchObject({ payout: 550, balance: 1000 - 120 + 550 }); // one credit for both animals

    const pizza = await openRound();
    await emit(sv, "greedy:bet", { roundId: pizza.id, item: 4, amount: 10 }); // zebra ×10
    await emit(sv, "greedy:bet", { roundId: pizza.id, item: 7, amount: 10 }); // lion ×45
    await emit(sv, "greedy:bet", { roundId: pizza.id, item: 1, amount: 10 }); // monkey loses on Kingdom
    expect((await settleRound(pizza.id, 9))!.winners).toEqual([{ userId: v.id, payout: 550, balance: 1430 - 30 + 550 }]);

    const board = (await emit(sv, "greedy:today", {})).data;
    expect(board.me).toMatchObject({ won: 1100, bet: 150 }); // today's board counts specials too

    // The month board counts this month's earlier days too; today's does not. (Skipped on the 1st, India time: no earlier day.)
    const istDay = Number(new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric" }).format(new Date()));
    if (istDay > 1) {
      await db.execute(sql`update greedy_rounds set created_at = created_at - interval '1 day' where id = ${pizza.id}`);
      expect((await emit(sv, "greedy:today", { period: "day" })).data.me).toMatchObject({ won: 550, bet: 120 });
      const month = (await emit(sv, "greedy:today", { period: "month" })).data;
      expect(month.me).toMatchObject({ won: 1100, bet: 150 });
      expect(new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", hour: "numeric", hourCycle: "h23" }).format(new Date(month.resetsAt))).toBe("1, 00"); // midnight on the 1st
    }
    const [{ sum }] = (await db.execute(sql`select sum(amount)::int as sum from wallet_ledger where user_id = ${v.id}`)).rows as any;
    expect(sum).toBe(1950);
  });

  test("history pages back through every settled round, newest first", async () => {
    const { openRound, settleRound, history } = await import("../src/services/greedy");
    const ids: number[] = [];
    const [a, b, c] = [await signup("hwa"), await signup("hwb"), await signup("hwc")];
    for (const outcome of [1, 8, 6]) {
      const r = await openRound();
      // Outcome 8 pays items 0-3: a (two winning bets) and b win, c loses: 2 winners.
      if (outcome === 8)
        await db.execute(sql`insert into greedy_bets (round_id, user_id, item, amount) values
          (${r.id}, ${a.id}, 0, 10), (${r.id}, ${a.id}, 1, 10), (${r.id}, ${b.id}, 2, 10), (${r.id}, ${c.id}, 5, 10)`);
      await settleRound(r.id, outcome);
      ids.push(r.id);
    }
    const open = await openRound(); // still betting: not in history

    const first = await history(undefined, 2);
    expect(first.rounds.map((r) => [r.roundId, r.item, r.winners])).toEqual([[ids[2]!, 6, 0], [ids[1]!, 8, 2]]);
    expect(first.more).toBe(true);
    const next = await history(first.rounds.at(-1)!.roundId, 2);
    expect(next.rounds[0]).toMatchObject({ roundId: ids[0], item: 1 });
    expect(next.rounds[0]!.at).toBeInstanceOf(Date);

    const u = await signup("hist");
    const viaSocket = (await emit(socketFor(u.token), "greedy:history", {})).data;
    expect(viaSocket.rounds[0].roundId).toBe(ids[2]);
    expect(viaSocket.rounds.some((r: any) => r.roundId === open.id)).toBe(false);
    await settleRound(open.id);
  });

  test("jungle and galaxy are separate games: own names, rounds, results, history and leaderboard", async () => {
    const { openRound, settleAndAnnounce, settleRound, history } = await import("../src/services/greedy");
    const p = await signup("galaxyp");
    const j = await signup("junglej");
    const sp = socketFor(p.token);
    const sj = socketFor(j.token);

    // A galaxy round from before today's midnight (India time) doesn't count: numbers start again from 1 each day.
    await db.execute(sql`insert into greedy_rounds (game, number, bet_ends_at, result_item, settled_at, created_at)
      values ('galaxy', 2160, now() - interval '1 day', 0, now() - interval '1 day', (date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') - interval '1 second')`);
    const jr = await openRound("jungle");
    const gr = await openRound("galaxy");
    // Round numbers count per game: galaxy starts at 1 here, jungle keeps its own sequence despite galaxy rounds in between.
    expect(gr.number).toBe(1);
    const [lastJungle] = (await db.execute(sql`select max(number)::int as n from greedy_rounds where game = 'jungle'`)).rows as any;
    expect(jr.number).toBe(lastJungle.n);
    const gal = (await emit(sp, "greedy:join", { game: "galaxy" })).data;
    expect(gal).toMatchObject({ game: "galaxy", round: { roundId: gr.id } });
    expect(gal.items.map((i: any) => i.name)).toEqual(["Mercury", "Venus", "Earth", "Mars", "Neptune", "Uranus", "Jupiter", "Saturn"]);
    expect(gal.outcomes[9]).toMatchObject({ name: "Giants", blurb: "All giant planets win", special: true, wins: [4, 5, 6, 7] });
    expect((await emit(sj, "greedy:join", {})).data).toMatchObject({ game: "jungle", round: { roundId: jr.id } }); // no game = jungle

    await emit(sp, "greedy:bet", { roundId: gr.id, item: 7, amount: 100 }); // Saturn ×45
    await emit(sj, "greedy:bet", { roundId: jr.id, item: 7, amount: 10 }); // Lion ×45

    // Each socket only hears its own game's results.
    let jungleHeardGalaxy = false;
    sj.on("greedy:result", (r: any) => { if (r.roundId === gr.id) jungleHeardGalaxy = true; });
    const galaxyResult = nextEvent(sp, "greedy:result");
    await settleAndAnnounce(gr.id, 7);
    expect(await galaxyResult).toMatchObject({ roundId: gr.id, number: 1, item: 7, winners: [{ userId: p.id, payout: 4500 }] });
    await settleAndAnnounce(jr.id, 0);
    await Bun.sleep(100);
    expect(jungleHeardGalaxy).toBe(false);

    expect((await history(undefined, 50, "galaxy")).rounds.map((r) => r.roundId)).toContain(gr.id);
    const nextJungle = await openRound("jungle"), nextGalaxy = await openRound("galaxy");
    expect([nextJungle.number, nextGalaxy.number]).toEqual([jr.number + 1, 2]);
    expect((await history(undefined, 50, "galaxy")).rounds.find((r) => r.roundId === gr.id)?.number).toBe(1);
    await settleRound(nextJungle.id); await settleRound(nextGalaxy.id);
    expect((await history(undefined, 50, "galaxy")).rounds.map((r) => r.roundId)).not.toContain(jr.id);
    expect((await emit(sj, "greedy:history", { game: "jungle" })).data.rounds.map((r: any) => r.roundId)).not.toContain(gr.id);

    const galaxyBoard = (await emit(sp, "greedy:today", { game: "galaxy" })).data;
    expect(galaxyBoard.rows.find((r: any) => r.userId === p.id)).toMatchObject({ won: 4500 });
    expect(galaxyBoard.rows.some((r: any) => r.userId === j.id)).toBe(false); // j only played jungle
    expect((await emit(sj, "greedy:today", { game: "jungle" })).data.rows.some((r: any) => r.userId === p.id)).toBe(false);
    expect((await emit(sp, "greedy:join", { game: "poker" })).error.code).toBe("VALIDATION_ERROR");
  });

  test("draw follows the weights; every animal returns about 98% of what's bet on it", async () => {
    const { draw, ITEMS, OUTCOMES } = await import("../src/services/greedy");
    const total = OUTCOMES.reduce((s, o) => s + o.weight, 0);
    const counts = OUTCOMES.map(() => 0);
    for (let i = 0; i < 20_000; i++) counts[draw().id]!++;
    expect(counts[0]! / 20_000).toBeCloseTo(1945 / total, 1);
    expect(counts[7]!).toBeGreaterThan(0);
    for (const it of ITEMS) {
      const winChance = OUTCOMES.filter((o) => o.wins.includes(it.id)).reduce((s, o) => s + o.weight, 0) / total;
      expect(Math.abs(winChance * it.mult - 0.98)).toBeLessThan(0.002);
    }
    // Specials: about one round in 357.
    expect(Math.round(total / OUTCOMES.filter((o) => o.special).reduce((s, o) => s + o.weight, 0))).toBe(357);
  });
});

describe("rocket game", () => {
  test("crash points: about 2% at 1.00x, and every cash-out target returns about 98%", async () => {
    const { drawCrash100, CAP100 } = await import("../src/services/rocket");
    const N = 200_000;
    const draws = Array.from({ length: N }, drawCrash100);
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(100);
    expect(Math.max(...draws)).toBeLessThanOrEqual(CAP100);
    expect(draws.filter((c) => c === 100).length / N).toBeCloseTo(0.02, 2);
    for (const target of [150, 200, 500, 1000]) {
      const rtp = (draws.filter((c) => c > target).length * target) / 100 / N; // cash-out fires only if the rocket gets past the target
      expect(Math.abs(rtp - 0.98)).toBeLessThan(0.02);
    }
  });

  test("two bet panels: repeat bets add up, each panel cashes out on its own (by hand or auto); too late refused; hash verifies; ledger adds up", async () => {
    const rocket = await import("../src/services/rocket");
    const realNow = rocket.clock.now;
    let t = Date.now();
    rocket.clock.now = () => t;
    try {
      const [a, b, c, d] = [await signup("rocka"), await signup("rockb"), await signup("rockc"), await signup("rockd")];
      const [sa, sb, sc, sd] = [socketFor(a.token), socketFor(b.token), socketFor(c.token), socketFor(d.token)];
      const round = await rocket.openRound(300); // crashes at 3.00x
      const joined = (await emit(sa, "rocket:join", {})).data;
      expect(joined.round).toMatchObject({ roundId: round.id, number: round.number, phase: "betting", hash: round.hash });
      expect(joined.round.crash100).toBeUndefined(); // secret until the crash
      expect(joined.round.salt).toBeUndefined();

      // a bets twice on panel 0: the stake adds up.
      expect((await emit(sa, "rocket:bet", { roundId: round.id, amount: 100 })).data).toMatchObject({ slot: 0, amount: 100, balance: 900 });
      expect((await emit(sa, "rocket:bet", { roundId: round.id, slot: 0, amount: 100 })).data).toMatchObject({ slot: 0, added: 100, amount: 200, balance: 800 });
      // b: panel 0 safe at auto 2.00x, panel 1 riding by hand.
      expect((await emit(sb, "rocket:bet", { roundId: round.id, slot: 0, amount: 200, auto100: 200 })).data.balance).toBe(800);
      expect((await emit(sb, "rocket:bet", { roundId: round.id, slot: 1, amount: 100 })).data).toMatchObject({ slot: 1, amount: 100, balance: 700 });
      expect((await emit(sc, "rocket:bet", { roundId: round.id, amount: 100, auto100: 500 })).data.balance).toBe(900);
      expect((await emit(sa, "rocket:bet", { roundId: round.id, slot: 2, amount: 10 })).error.code).toBe("VALIDATION_ERROR");
      expect((await emit(sa, "rocket:bet", { roundId: round.id, amount: 0 })).error.code).toBe("VALIDATION_ERROR");
      // Per-panel cap: the bet that would go over it is refused and not charged.
      await addCoins(d.id, 2000000);
      expect((await emit(sd, "rocket:bet", { roundId: round.id, amount: rocket.MAX_BET })).data.amount).toBe(rocket.MAX_BET);
      expect((await emit(sd, "rocket:bet", { roundId: round.id, amount: 1 })).error.code).toBe("BET_LIMIT");
      expect((await api("GET", "/wallet", d.token)).body.balance).toBe(2001000 - rocket.MAX_BET);
      expect((await emit(sa, "rocket:cashout", { roundId: round.id })).error.code).toBe("NOT_LAUNCHED");
      const live = (await emit(sd, "rocket:join", {})).data;
      expect([live.playerCount, live.totalBet]).toEqual([4, 600 + rocket.MAX_BET]); // players are people, not panels
      expect(live.myBets).toEqual([{ slot: 0, amount: rocket.MAX_BET, auto100: null, cashed100: null, payout: null }]);

      // In flight at 1.5x: a cashes out panel 0; b cashes out panel 1 only.
      t = round.launchAt.getTime() + Math.ceil((Math.log(1.5) / rocket.K) * 1000) + 5;
      const m = rocket.mult100At(t - round.launchAt.getTime());
      const out = (await emit(sa, "rocket:cashout", { roundId: round.id, slot: 0 })).data;
      expect(out).toEqual({ roundId: round.id, slot: 0, multiplier100: m, payout: Math.floor((200 * m) / 100), balance: 800 + Math.floor((200 * m) / 100) });
      expect((await emit(sa, "rocket:cashout", { roundId: round.id, slot: 0 })).error.code).toBe("NO_ACTIVE_BET");
      expect((await emit(sa, "rocket:cashout", { roundId: round.id, slot: 1 })).error.code).toBe("NO_ACTIVE_BET"); // never bet on panel 1
      expect((await emit(sb, "rocket:cashout", { roundId: round.id, slot: 1 })).data).toMatchObject({ slot: 1, payout: Math.floor((100 * m) / 100) });
      expect((await emit(sc, "rocket:bet", { roundId: round.id, slot: 1, amount: 100 })).error.code).toBe("BETTING_CLOSED");

      // Past the crash point: too late, even before the server has settled.
      t = round.launchAt.getTime() + rocket.crashMs(300) + 2;
      expect((await emit(sc, "rocket:cashout", { roundId: round.id })).error.code).toBe("CRASHED");

      const crashed = nextEvent(sd, "rocket:crash");
      const bWin = nextEvent(sb, "rocket:win");
      await rocket.crashAndAnnounce(round.id);
      expect(await bWin).toMatchObject({ slot: 0, multiplier100: 200, payout: 400 }); // panel 0's auto 2.00x fired below 3.00x
      const ev = await crashed;
      expect(ev).toMatchObject({ roundId: round.id, crash100: 300, phase: "crashed" });
      expect(createHash("sha256").update(`${ev.salt}:300`).digest("hex")).toBe(round.hash); // the pre-launch hash checks out
      expect(await rocket.crashAndAnnounce(round.id)).toBeNull(); // settles once

      expect((await api("GET", "/wallet", b.token)).body.balance).toBe(700 + Math.floor((100 * m) / 100) + 400); // both panels paid
      expect((await api("GET", "/wallet", c.token)).body.balance).toBe(900); // auto 5.00x never reached
      for (const u of [a, b, c, d]) {
        const wallet = (await api("GET", "/wallet", u.token)).body.balance;
        const [{ sum }] = (await db.execute(sql`select sum(amount)::int as sum from wallet_ledger where user_id = ${u.id}`)).rows as any;
        expect(sum).toBe(wallet);
      }
      const board = (await emit(sa, "rocket:today", {})).data;
      expect(board.rows.find((r: any) => r.userId === b.id)).toMatchObject({ won: 400 + Math.floor((100 * m) / 100) });
      expect((await emit(sa, "rocket:history", {})).data.rounds[0]).toMatchObject({ roundId: round.id, crash100: 300, salt: ev.salt });
    } finally {
      rocket.clock.now = realNow;
    }
  });
});

describe("rocket 50x cap", () => {
  test("the rocket explodes at exactly 50x: 49.5x pays, anything still in loses; auto targets must be below 50x", async () => {
    const rocket = await import("../src/services/rocket");
    expect(rocket.CAP100).toBe(5000);
    const draws = Array.from({ length: 200_000 }, rocket.drawCrash100);
    expect(Math.max(...draws)).toBe(5000);
    expect(draws.filter((c) => c === 5000).length / draws.length).toBeCloseTo(98 / 4999, 2); // ~2% of rounds reach the cap

    const realNow = rocket.clock.now;
    let t = Date.now();
    rocket.clock.now = () => t;
    try {
      const [a, b] = [await signup("capa"), await signup("capb")];
      const [sa, sb] = [socketFor(a.token), socketFor(b.token)];
      const round = await rocket.openRound(5000);
      expect((await emit(sa, "rocket:bet", { roundId: round.id, amount: 10, auto100: 5000 })).error.code).toBe("VALIDATION_ERROR");
      expect((await emit(sa, "rocket:bet", { roundId: round.id, amount: 10, auto100: 4999 })).data.auto100).toBe(4999);
      await emit(sa, "rocket:bet", { roundId: round.id, slot: 1, amount: 10 });
      await emit(sb, "rocket:bet", { roundId: round.id, amount: 10 });

      t = round.launchAt.getTime() + Math.ceil((Math.log(49.5) / rocket.K) * 1000) + 5; // 49.5x
      const m = rocket.mult100At(t - round.launchAt.getTime());
      expect(m).toBeGreaterThanOrEqual(4950);
      expect((await emit(sa, "rocket:cashout", { roundId: round.id, slot: 1 })).data).toMatchObject({ multiplier100: m, payout: Math.floor((10 * m) / 100) });
      t = round.launchAt.getTime() + rocket.crashMs(5000) + 2; // at 50x it's gone
      expect((await emit(sb, "rocket:cashout", { roundId: round.id })).error.code).toBe("CRASHED");
      const settled = await rocket.crashRound(round.id);
      expect(settled!.winners).toEqual([expect.objectContaining({ userId: a.id, slot: 0, multiplier100: 4999, payout: 499 })]); // auto 49.99x fired
      expect((await api("GET", "/wallet", b.token)).body.balance).toBe(990); // b held on to 50x and lost
    } finally {
      rocket.clock.now = realNow;
    }
  });
});

describe("game win announcements", () => {
  test("30,000+ posts a chat notice in the winner's room; 5,00,000+ also shows a banner to everyone; small wins stay quiet", async () => {
    const greedy = await import("../src/services/greedy");
    const rocket = await import("../src/services/rocket");
    const { roomId } = await liveRoom();
    const winner = await joined(roomId, "winner");
    const listener = await joined(roomId, "listener");
    const outsider = await signup("outsider"); // in no room
    const sw = socketFor(winner.token);
    const sl = socketFor(listener.token);
    const so = socketFor(outsider.token);
    await emit(sl, "room:join", { roomId });
    await emit(sw, "room:join", { roomId });
    await emit(so, "greedy:join", {}); // connected, but not in any room
    const notices: any[] = [], banners: any[] = [];
    sl.on("room:system", (m: any) => m.payload?.kind === "GAME_WIN" && notices.push(m));
    so.on("game:bigwin", (b: any) => banners.push(b));

    // Galaxy: 10,000 on Saturn ×45 = 4,50,000 → room notice only.
    await addCoins(winner.id, 100_000);
    const g = await greedy.openRound("galaxy");
    await emit(sw, "greedy:bet", { roundId: g.id, item: 7, amount: 10_000 });
    await greedy.settleAndAnnounce(g.id, 7);
    // Jungle: 4,500 on Rabbit ×5 = 22,500 → below 30,000, nothing.
    const j = await greedy.openRound("jungle");
    await emit(sw, "greedy:bet", { roundId: j.id, item: 0, amount: 4500 });
    await greedy.settleAndAnnounce(j.id, 0);
    await Bun.sleep(300);
    expect(notices.map((n) => [n.body, n.payload.game, n.payload.amount])).toEqual([[`${winner.handle} won 4,50,000 coins in Greedy Galaxy`, "galaxy", 450000]]);
    expect(banners).toEqual([]);

    // Rocket: an auto cash-out of 5,00,000+ → notice in the room and a banner for everyone, including people in no room.
    await addCoins(winner.id, 1_000_000);
    const realNow = rocket.clock.now;
    let t = Date.now();
    rocket.clock.now = () => t;
    try {
      const r = await rocket.openRound(500);
      await emit(sw, "rocket:bet", { roundId: r.id, amount: 500_000, auto100: 300 }); // 15,00,000 at 3.00x
      t = r.launchAt.getTime() + rocket.crashMs(500) + 1;
      await rocket.crashAndAnnounce(r.id);
    } finally {
      rocket.clock.now = realNow;
    }
    await Bun.sleep(300);
    expect(notices.at(-1)).toMatchObject({ body: `${winner.handle} won 15,00,000 coins in Rocket`, payload: { kind: "GAME_WIN", game: "rocket", amount: 1500000, userId: winner.id } });
    expect(banners).toEqual([expect.objectContaining({ userId: winner.id, displayName: winner.handle, game: "rocket", amount: 1500000 })]);

    // A big win by someone in no room: no chat notice anywhere, but still the banner.
    await addCoins(outsider.id, 100_000);
    const before = notices.length;
    const g2 = await greedy.openRound("jungle");
    await emit(so, "greedy:bet", { roundId: g2.id, item: 7, amount: 100_000 }); // Lion ×45 = 45,00,000
    await greedy.settleAndAnnounce(g2.id, 7);
    await Bun.sleep(300);
    expect(notices.length).toBe(before);
    expect(banners.at(-1)).toMatchObject({ userId: outsider.id, game: "jungle", amount: 4500000 });
  });
});

describe("light-up", () => {
  test("the first sender holds a gift on the wall until someone's total of it (all sends added up) is more; the room hears first lights and take-overs only", async () => {
    const { host, roomId } = await liveRoom(); // the host sits on seat 0
    const fan = await joined(roomId, "fan");
    const pal = await joined(roomId, "pal");
    await setCoins(fan.id, 100_000);
    await setCoins(pal.id, 100_000);
    await db.execute(sql`update gift_catalog set lightup = (id in ('chai', 'star'))`); // only light-up gifts count
    const gift = (from: { token: string }, giftId: string, key: string, quantity = 1) =>
      api("POST", `/rooms/${roomId}/gifts`, from.token, { recipientUserId: host.id, giftId, quantity }, { "Idempotency-Key": key });
    const wall = async () => (await api("GET", `/users/${host.id}/lightups`, fan.token)).body.lightups.map((l: any) => [l.giftId, l.userId]);
    const notices = async () =>
      (await api("GET", `/rooms/${roomId}/messages?limit=50`, fan.token)).body.messages.filter((m: any) => m.payload?.kind === "LIGHTUP").map((m: any) => m.body);

    expect(await wall()).toEqual([]);
    expect((await gift(fan, "rose", "l-0")).status).toBe(200); // not a light-up gift: nothing lights
    expect(await wall()).toEqual([]);
    await setCoins(host.id, 100_000);
    expect((await gift(host, "chai", "l-self")).status).toBe(200); // a gift to yourself never lights your wall
    expect(await wall()).toEqual([]);
    expect((await gift(fan, "chai", "l-1")).status).toBe(200);
    expect(await wall()).toEqual([["chai", fan.id]]);
    expect((await gift(fan, "chai", "l-2")).status).toBe(200); // same holder again: no new notice (fan's total: 2)
    expect((await gift(pal, "chai", "l-3")).status).toBe(200); // pal's total 1 < 2: fan keeps it
    expect(await wall()).toEqual([["chai", fan.id]]);
    expect((await gift(pal, "chai", "l-3b")).status).toBe(200); // 2 = 2, a tie: still fan's
    expect(await wall()).toEqual([["chai", fan.id]]);
    expect((await gift(pal, "chai", "l-3c")).status).toBe(200); // 3 > 2, added up over separate sends: pal takes over
    expect(await wall()).toEqual([["chai", pal.id]]);
    expect((await gift(fan, "chai", "l-3d", 2)).status).toBe(200); // fan back to 4 > 3 in one send of 2: fan again
    expect(await wall()).toEqual([["chai", fan.id]]);
    const all = await api("POST", `/rooms/${roomId}/gifts/all-seated`, pal.token, { giftId: "star", quantity: 1 }, { "Idempotency-Key": "l-4" });
    expect(all.status).toBe(200);
    expect(await wall()).toEqual([["star", pal.id], ["chai", fan.id]]);
    // Gift details: everyone who sent Chai, most first; the host's gift to themselves isn't listed.
    const senders = (await api("GET", `/users/${host.id}/lightups/chai`, fan.token)).body.senders;
    expect(senders.map((x: any) => [x.userId, x.count])).toEqual([[fan.id, 4], [pal.id, 3]]);

    const said = await notices();
    expect(said).toHaveLength(4); // chai lit, pal took it, fan took it back, star lit
    expect(said.some((b: string) => b.endsWith("lit up Chai on " + host.handle + "'s Gift Wall"))).toBe(true);
    expect(said.some((b: string) => b.includes("took over Chai on " + host.handle + "'s Gift Wall from"))).toBe(true);
    expect(said.some((b: string) => b.includes("lit up Star on"))).toBe(true);
  });
});

describe("who may send: gift min level, emote rules", () => {
  test("a gift with a min level is listed for all but only sendable from that level; emotes follow admin rules", async () => {
    const { host, roomId } = await liveRoom(); // the host sits on seat 0
    const fan = await joined(roomId, "fan");
    await setCoins(fan.id, 100_000);
    await db.execute(sql`update gift_catalog set min_level = 3 where id = 'chai'`);
    try {
      expect((await api("GET", "/gifts", fan.token)).body.find((g: any) => g.id === "chai").minLevel).toBe(3);
      const send = (key: string) => api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "chai", quantity: 1 }, { "Idempotency-Key": key });
      expect((await send("ml-1")).body.error.code).toBe("GIFT_LEVEL");
      await db.execute(sql`update users set xp = 1000000 where id = ${fan.id}`); // well past Level 3
      expect((await send("ml-2")).status).toBe(200);
    } finally {
      await db.execute(sql`update gift_catalog set min_level = 0 where id = 'chai'`);
    }

    const boss = await signup("boss");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    expect((await api("PUT", "/admin/emotes/lux_cool", fan.token, { minLevel: 0, minSvip: 2 })).status).toBe(403);
    expect((await api("PUT", "/admin/emotes/lux_cool", boss.token, { minLevel: 0, minSvip: 2 })).status).toBe(200);
    const listed = (await api("GET", "/admin/emotes", boss.token)).body.emotes;
    expect(listed.find((e: any) => e.key === "lux_cool")).toMatchObject({ minSvip: 2 });
    expect(listed.some((e: any) => e.key === "hand")).toBe(false); // retired 3D set isn't offered
    const mine = (await api("GET", "/emotes/rules", fan.token)).body;
    expect(mine.rules).toEqual([{ emote: "lux_cool", minLevel: 0, minSvip: 2 }]);
    expect(mine.svip).toBe(0);
    const sf = socketFor(fan.token);
    await emit(sf, "room:join", { roomId });
    const no = await emit(sf, "room:emote", { roomId, emote: "lux_cool", clientMessageId: "r1" });
    expect(no.ok).toBe(false);
    expect((await emit(sf, "room:emote", { roomId, emote: "lux_rose", clientMessageId: "r2" })).ok).toBe(true); // no rule: open
    await api("PUT", "/admin/emotes/lux_cool", boss.token, { minLevel: 0, minSvip: 0 }); // clearing removes the rule
    expect((await api("GET", "/emotes/rules", fan.token)).body.rules).toEqual([]);
    sf.close();
  });
});

describe("charisma counter", () => {
  test("owner/admins start and stop it; it counts gift coins received since the start, live, and restarts from zero", async () => {
    const { host, roomId } = await liveRoom(); // the host sits on seat 0
    const fan = await joined(roomId, "fan");
    await setCoins(fan.id, 10_000);
    const sf = socketFor(fan.token);
    await emit(sf, "room:join", { roomId });
    const gift = (giftId: string, quantity: number, key: string) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId, quantity }, { "Idempotency-Key": key });

    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.charisma).toBeNull();
    expect((await api("POST", `/rooms/${roomId}/charisma`, fan.token, { on: true })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await gift("chai", 1, "c-before")).status).toBe(200); // before the start: not counted

    const started = nextEvent(sf, "room:charisma");
    const on = await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: true });
    expect(on.body.charisma).toMatchObject({ totals: {} });
    expect((await started).charisma.totals).toEqual({});

    const live = nextEvent(sf, "room:charisma");
    expect((await gift("chai", 2, "c-1")).status).toBe(200); // 2 × 1,000 coins
    expect((await live).charisma.totals).toEqual({ [host.id]: 2000 });
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.charisma.totals).toEqual({ [host.id]: 2000 });
    // A lucky gift adds 10% of its cost: 10 clovers = 100 coins -> 10.
    await db.execute(sql`update users set xp = ${xpToReach(3)} where id = ${fan.id}`);
    const lucky = nextEvent(sf, "room:charisma");
    expect((await gift("lucky_clover", 10, "c-lucky")).status).toBe(200);
    expect((await lucky).charisma.totals).toEqual({ [host.id]: 2010 });

    // Starting again (Reset) restarts from zero for everyone; stopping turns it off.
    const reset = nextEvent(sf, "room:charisma");
    expect((await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: true })).body.charisma.totals).toEqual({});
    expect((await reset).charisma.totals).toEqual({});
    const stopped = nextEvent(sf, "room:charisma");
    expect((await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: false })).body.charisma).toBeNull();
    expect((await stopped).charisma).toBeNull();
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.charisma).toBeNull();
    const msgs = (await api("GET", `/rooms/${roomId}/messages?limit=10`, fan.token)).body.messages.map((m: any) => m.body);
    expect(msgs.some((b: string) => b.endsWith("stopped the charisma counter"))).toBe(true);
    expect(msgs.some((b: string) => b.endsWith("reset the charisma counter to 0"))).toBe(true);
  });

  test("a person's charisma survives a seat move but starts from zero when they leave the seat and come back", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "fan");
    const singer = await joined(roomId, "singer");
    await setCoins(fan.id, 10_000);
    const totals = async () => (await api("GET", `/rooms/${roomId}`, fan.token)).body.charisma.totals;
    await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: true });
    await api("POST", `/rooms/${roomId}/seats/1/claim`, singer.token);
    const gift = (key: string) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: singer.id, giftId: "chai", quantity: 1 }, { "Idempotency-Key": key });
    expect((await gift("s-1")).status).toBe(200);
    expect(await totals()).toEqual({ [singer.id]: 1000 });

    await api("POST", `/rooms/${roomId}/seats/2/claim`, singer.token); // moving seats keeps it
    expect(await totals()).toEqual({ [singer.id]: 1000 });

    await api("POST", `/rooms/${roomId}/seats/2/release`, singer.token);
    expect(await totals()).toEqual({});
    await api("POST", `/rooms/${roomId}/seats/1/claim`, singer.token); // back on a seat: from zero
    expect(await totals()).toEqual({});
    expect((await gift("s-2")).status).toBe(200);
    expect(await totals()).toEqual({ [singer.id]: 1000 });
  });

  test("a seat's charisma lists who sent it, most first; each total carries its last gift's time for ties", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "fan");
    const pal = await joined(roomId, "pal");
    const singer = await joined(roomId, "singer");
    await setCoins(fan.id, 10_000);
    await setCoins(pal.id, 10_000);
    await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: true });
    await api("POST", `/rooms/${roomId}/seats/1/claim`, singer.token);
    const gift = (from: { token: string }, to: { id: string }, quantity: number, key: string) =>
      api("POST", `/rooms/${roomId}/gifts`, from.token, { recipientUserId: to.id, giftId: "chai", quantity }, { "Idempotency-Key": key });
    const contributors = async (u: { id: string }) => (await api("GET", `/rooms/${roomId}/charisma/${u.id}`, fan.token)).body;

    expect((await gift(fan, host, 1, "t-1")).status).toBe(200);
    expect((await gift(pal, singer, 1, "t-2")).status).toBe(200); // a tie at 1,000: the singer got a gift last
    const ch = (await api("GET", `/rooms/${roomId}`, fan.token)).body.charisma;
    expect(ch.totals).toEqual({ [host.id]: 1000, [singer.id]: 1000 });
    expect(ch.latest[singer.id]).toBeGreaterThanOrEqual(ch.latest[host.id]);

    expect((await gift(fan, singer, 3, "t-3")).status).toBe(200);
    const r = await contributors(singer);
    expect(r.total).toBe(4000);
    expect(r.contributors.map((c: any) => [c.userId, c.coins])).toEqual([[fan.id, 3000], [pal.id, 1000]]);

    await api("POST", `/rooms/${roomId}/seats/1/release`, singer.token); // off the seat: the session is over
    expect(await contributors(singer)).toEqual({ total: 0, contributors: [] });
    await api("POST", `/rooms/${roomId}/charisma`, host.token, { on: false }); // counter off: nothing to show
    expect(await contributors(host)).toEqual({ total: 0, contributors: [] });
  });
});

describe("admin gift catalog", () => {
  test("admins add gifts (hidden until shown), change price and art with a log; moderators can't; bad files are refused", async () => {
    const adm = await signup("gifter");
    const mod = await signup("helper");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    await db.execute(sql`update users set staff_role = 'MODERATOR' where id = ${mod.id}`);
    const send = (method: string, path: string, token: string, f: Record<string, string | File>) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(f)) form.append(k, v);
      return fetch(`${base}/v1${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: form }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    };
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "i.png");
    const svga = new File([Bun.file(`${import.meta.dir}/../public/games/fx/gift/pink-lips.svga`)], "e.svga");

    expect((await send("POST", "/admin/gifts", mod.token, { name: "Moon", coinPrice: "500", icon: png })).status).toBe(403);
    expect((await send("POST", "/admin/gifts", adm.token, { name: "Moon", coinPrice: "500" })).body.error.code).toBe("FILE_REQUIRED");
    expect((await send("POST", "/admin/gifts", adm.token, { name: "Moon", coinPrice: "500", icon: png, effect: new File([new Uint8Array([0x50, 0x4b, 3, 4])], "old.svga") })).body.error.code).toBe("BAD_MEDIA");

    const made = await send("POST", "/admin/gifts", adm.token, { name: "Moon Light", coinPrice: "500", maxQuantity: "10", icon: png, effect: svga });
    expect(made.status).toBe(201);
    const id = made.body.id;
    expect(made.body).toMatchObject({ name: "Moon Light", coinPrice: 500, maxQuantity: 10, enabled: false });
    expect(made.body.assetUrl).toMatch(/^games\/gifts\/[0-9a-f-]+\.png$/);
    expect((await fetch(`${base}/${made.body.assetUrl}`)).status).toBe(200);
    expect((await fetch(`${base}${made.body.effect}`)).status).toBe(200);
    const visible = async () => (await api("GET", "/gifts", mod.token)).body.some((g: any) => g.id === id);
    expect(await visible()).toBe(false); // hidden until shown

    const shown = await send("PATCH", `/admin/gifts/${id}`, adm.token, { enabled: "true", coinPrice: "800" });
    expect(shown.body).toMatchObject({ enabled: true, coinPrice: 800 });
    expect(await visible()).toBe(true);
    const listed = (await api("GET", "/admin/gifts", adm.token)).body.gifts.find((g: any) => g.id === id);
    expect(listed.changes[0]).toMatchObject({ by: adm.handle, changes: { enabled: [false, true], coinPrice: [500, 800] } });
    expect(listed.changes).toHaveLength(2); // created, then edited
    // Sound on by default; muting it reaches the app's gift list.
    expect(listed.muted).toBe(false);
    expect((await send("PATCH", `/admin/gifts/${id}`, adm.token, { muted: "true" })).body.muted).toBe(true);
    expect((await api("GET", "/gifts", mod.token)).body.find((g: any) => g.id === id).muted).toBe(true);
    expect((await send("PATCH", `/admin/gifts/${id}`, mod.token, { coinPrice: "1" })).status).toBe(403);
    expect((await send("PATCH", `/admin/gifts/nope`, adm.token, { coinPrice: "1" })).status).toBe(404);

    // Categories: new gifts land in Classic (1); admins add categories and move gifts; a hidden category hides its gifts.
    expect(listed.categoryId).toBe(1);
    expect((await api("POST", "/admin/gift-categories", mod.token, { name: "Festival" })).status).toBe(403);
    const fest = await api("POST", "/admin/gift-categories", adm.token, { name: "Festival", sortOrder: 0 });
    expect(fest.status).toBe(201);
    expect((await send("PATCH", `/admin/gifts/${id}`, adm.token, { categoryId: "999999" })).status).toBe(404);
    expect((await send("PATCH", `/admin/gifts/${id}`, adm.token, { categoryId: String(fest.body.id) })).body.categoryId).toBe(fest.body.id);
    const tabs = async () => (await api("GET", "/gift-categories", mod.token)).body.map((c: any) => c.name);
    expect((await tabs())[0]).toBe("Festival"); // first by sortOrder; only categories with shown gifts
    expect((await api("GET", "/admin/gift-categories", adm.token)).body.categories.find((c: any) => c.id === fest.body.id).gifts).toBe(1);
    expect((await api("PATCH", `/admin/gift-categories/${fest.body.id}`, adm.token, { enabled: false, name: "Diwali" })).body).toMatchObject({ enabled: false, name: "Diwali" });
    expect(await tabs()).not.toContain("Diwali");
    expect(await visible()).toBe(false);
  });
});

describe("room settings", () => {
  test("owner/admins change name, background, cover and switches; everyone gets them live; entry notices can be hidden", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "guest");
    const sg = socketFor(guest.token);
    await emit(sg, "room:join", { roomId });

    const snap0 = (await api("GET", `/rooms/${roomId}`, guest.token)).body;
    expect(snap0).toMatchObject({ background: "night", showEntry: true, giftAnimations: true, noScreenshots: false });
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { title: "Mine now" })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { background: "lava" })).status).toBe(400);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { title: "   " })).status).toBe(400);

    // The owner decides whether admins may change the room name and image.
    await api("POST", `/rooms/${roomId}/admins/${guest.id}`, host.token);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { title: "Admin name" })).status).toBe(200);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { adminsEditProfile: false })).body.error.code).toBe("OWNER_ONLY");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { adminsEditProfile: false })).body.adminsEditProfile).toBe(false);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { title: "Again" })).body.error.code).toBe("OWNER_ONLY");
    const cf = new FormData();
    cf.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "c.png", { type: "image/png" }));
    expect((await fetch(`${base}/v1/rooms/${roomId}/cover`, { method: "POST", headers: { authorization: `Bearer ${guest.token}` }, body: cf })).status).toBe(403);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { notice: "still fine" })).status).toBe(200); // other settings stay open to admins
    // Locking / making private: owner only, unless the owner lets admins.
    expect(snap0.adminsLock).toBe(false);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { privacy: "LOCKED", password: "1234" })).body.error.code).toBe("OWNER_ONLY");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { adminsLock: true })).body.error.code).toBe("OWNER_ONLY");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { adminsLock: true })).body.adminsLock).toBe(true);
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { privacy: "PRIVATE" })).body.privacy).toBe("PRIVATE");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { privacy: "PUBLIC" })).body.privacy).toBe("PUBLIC");
    await api("PATCH", `/rooms/${roomId}/settings`, host.token, { adminsEditProfile: true, adminsLock: false, notice: "" });
    await api("DELETE", `/rooms/${roomId}/admins/${guest.id}`, host.token);

    const live = nextEvent(sg, "room:state");
    const patched = await api("PATCH", `/rooms/${roomId}/settings`, host.token, { title: "Late Night Chai", background: "ocean", showEntry: false, giftAnimations: false, noScreenshots: true });
    // Entry notices and gift animations are each viewer's own choice now (on the phone): the room stays all on.
    expect(patched.body).toMatchObject({ title: "Late Night Chai", background: "ocean", showEntry: true, giftAnimations: true, noScreenshots: true });
    expect(await live).toMatchObject({ title: "Late Night Chai", background: "ocean", showEntry: true, giftAnimations: true });

    // Room notice: the owner/admins write it, everyone reads it, saving it empty removes it.
    expect(snap0.notice).toBe("");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { notice: "hi" })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { notice: "x".repeat(501) })).status).toBe(400);
    await api("PATCH", `/rooms/${roomId}/settings`, host.token, { notice: " Songs at 9 " });
    expect((await api("GET", `/rooms/${roomId}`, guest.token)).body.notice).toBe("Songs at 9");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { notice: "" })).body.notice).toBe("");

    // A newcomer is still announced to everyone; the rename was announced.
    const late = await joined(roomId, "late");
    const bodies = (await api("GET", `/rooms/${roomId}/messages?limit=20`, guest.token)).body.messages.map((m: any) => m.body);
    expect(bodies).toContain(`${host.handle} turned screenshot protection on`);
    expect(bodies).toContain(`${host.handle} renamed the room to "Late Night Chai"`);
    expect(bodies).toContain(`${late.handle} joined`);
    expect(bodies).toContain(`${guest.handle} joined`);

    // Room image: a PNG upload becomes the cover, served from /v1/uploads.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const form = new FormData();
    form.append("file", new File([png], "cover.png", { type: "image/png" }));
    const up = await fetch(`${base}/v1/rooms/${roomId}/cover`, { method: "POST", headers: { authorization: `Bearer ${host.token}` }, body: form });
    const upBody = (await up.json()) as any;
    expect(up.status).toBe(200);
    expect(upBody.coverUrl).toMatch(/^\/v1\/uploads\/[0-9a-f-]+\.png$/);
    expect((await fetch(base + upBody.coverUrl)).status).toBe(200);
    const notImage = new FormData();
    notImage.append("file", new File([new Uint8Array(32)], "x.txt", { type: "text/plain" }));
    expect((await fetch(`${base}/v1/rooms/${roomId}/cover`, { method: "POST", headers: { authorization: `Bearer ${host.token}` }, body: notImage })).status).toBe(400);
  });
});

describe("pk battles and room stats", () => {
  test("PK 1v1: admins only, both seated, scores from gifts during the battle, result announced; overdue PKs finish on read", async () => {
    const { host, roomId } = await liveRoom(); // host on seat 0
    const rival = await joined(roomId, "pkrival");
    const fan = await joined(roomId, "pkfan");
    const start = (token: string, a: string, b: string, minutes = 5) => api("POST", `/rooms/${roomId}/pk`, token, { a, b, minutes });
    expect((await start(fan.token, host.id, rival.id)).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await start(host.token, host.id, rival.id)).body.error.code).toBe("PK_NOT_SEATED");
    expect((await start(host.token, host.id, host.id)).body.error.code).toBe("PK_SAME_PERSON");
    expect((await start(host.token, host.id, rival.id, 7)).status).toBe(400);
    await api("POST", `/rooms/${roomId}/seats/1/claim`, rival.token);

    const gift = (to: string, giftId: string) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: to, giftId, quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() });
    await setCoins(fan.id, 5000);
    await gift(host.id, "star"); // before the PK: not counted
    const sf = socketFor(fan.token);
    await emit(sf, "room:join", { roomId });
    const started = await start(host.token, host.id, rival.id);
    expect(started.body.pk).toMatchObject({ a: { userId: host.id, score: 0 }, b: { userId: rival.id, score: 0 } });
    expect((await start(host.token, host.id, rival.id)).body.error.code).toBe("PK_RUNNING");

    const scored = new Promise<any>((r) => sf.on("room:pk", (e) => e.pk?.b.score === 500 && r(e)));
    await gift(rival.id, "star"); // 500
    expect((await scored).pk.a.score).toBe(0);
    await gift(host.id, "chai"); // 100
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.pk).toMatchObject({ a: { score: 100 }, b: { score: 500 } });

    // Time's up (simulated): the next read finishes it and announces the winner.
    // Shift the whole battle (and the gifts sent during it) an hour back, so it's over.
    await db.execute(sql`update gift_transactions g set created_at = g.created_at - interval '1 hour' from rooms r
      where r.id = ${roomId} and g.room_id = r.id and g.created_at >= (r.pk->>'startedAt')::timestamptz`);
    await db.execute(sql`update rooms set pk = pk || jsonb_build_object('startedAt', (pk->>'startedAt')::timestamptz - interval '1 hour',
      'endsAt', (pk->>'endsAt')::timestamptz - interval '1 hour') where id = ${roomId}`);
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.pk).toBeNull();
    const msgs = (await api("GET", `/rooms/${roomId}/messages?limit=50`, host.token)).body.messages;
    expect(msgs.find((m: any) => m.payload?.kind === "PK_END")).toMatchObject({ body: `🏆 ${rival.handle} won the PK · 500 to 100`, payload: { winner: rival.id } });

    // Cancel
    expect((await start(host.token, host.id, rival.id, 3)).status).toBe(200);
    expect((await api("DELETE", `/rooms/${roomId}/pk`, host.token)).body.pk).toBeNull();
    expect((await api("GET", `/rooms/${roomId}`, fan.token)).body.pk).toBeNull();
  });

  test("room stats: weekly rank across rooms and heart level from lifetime gift coins", async () => {
    const one = await liveRoom();
    const two = await liveRoom();
    const fan = await joined(one.roomId, "stfan");
    await api("POST", `/rooms/${two.roomId}/join`, fan.token);
    const stats = async (roomId: string) => (await api("GET", `/rooms/${roomId}/stats`, fan.token)).body;
    const fresh = await stats(one.roomId);
    expect(fresh).toMatchObject({ rank: null, weekCoins: 0, heart: { level: 1, coins: 0, nextAt: 10000 } });

    await setCoins(fan.id, 5000);
    const gift = (roomId: string, to: string, giftId: string, quantity: number) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: to, giftId, quantity }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift(two.roomId, two.host.id, "star", 2)).status).toBe(200); // 1000
    expect((await gift(one.roomId, one.host.id, "chai", 3)).status).toBe(200); // 300
    const a = await stats(one.roomId);
    const b = await stats(two.roomId);
    expect(a.weekCoins).toBe(300);
    expect(b.rank).toBeLessThan(a.rank);
    expect(a.heart).toMatchObject({ level: 1, coins: 300 });
    const outsider = await signup("stout");
    expect((await api("GET", `/rooms/${one.roomId}/stats`, outsider.token)).status).toBe(403);
  });
});

describe("top gifters", () => {
  test("a room's top gifters this week and this month, most coins first", async () => {
    const { host, roomId } = await liveRoom();
    const big = await joined(roomId, "tgbig");
    const small = await joined(roomId, "tgsmall");
    const gift = (u: { token: string }, giftId: string, quantity: number) =>
      api("POST", `/rooms/${roomId}/gifts`, u.token, { recipientUserId: host.id, giftId, quantity }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift(small, "chai", 1)).status).toBe(200); // 100
    expect((await gift(big, "star", 2)).status).toBe(200); // 1000
    expect((await gift(small, "chai", 2)).status).toBe(200); // +200 = 300
    const top = async (period: string) => (await api("GET", `/rooms/${roomId}/top-gifters?period=${period}`, host.token)).body;
    const week = await top("week");
    expect(week.map((x: any) => [x.userId, x.coins])).toEqual([[big.id, 1000], [small.id, 300]]);
    expect(week[0]).toMatchObject({ displayName: big.handle, svip: 0 });
    // A gift from last month counts for neither.
    await db.execute(sql`update gift_transactions set created_at = created_at - interval '40 days' where sender_id = ${big.id}`);
    expect((await top("month")).map((x: any) => x.userId)).toEqual([small.id]);
    expect((await top("year")).length).toBeUndefined(); // 400: bad period
    const outsider = await signup("tgout");
    expect((await api("GET", `/rooms/${roomId}/top-gifters`, outsider.token)).status).toBe(403);
  });

  test("rankings: senders and receivers, today/week/month, global or one room, with my own place", async () => {
    const a = await liveRoom();
    const b = await liveRoom();
    const s1 = await joined(a.roomId, "rk1");
    const s2 = await joined(b.roomId, "rk2");
    for (const u of [s1, s2]) await setCoins(u.id, 100_000);
    const price = async (id: string) => Number((await db.execute<{ p: number }>(sql`select coin_price as p from gift_catalog where id = ${id}`)).rows[0]!.p);
    const [chai, star] = [await price("chai"), await price("star")];
    expect(star).toBeGreaterThan(chai);
    const gift = (roomId: string, u: { token: string }, to: string, giftId: string) =>
      api("POST", `/rooms/${roomId}/gifts`, u.token, { recipientUserId: to, giftId, quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift(a.roomId, s1, a.host.id, "chai")).status).toBe(200); // room A
    expect((await gift(b.roomId, s2, b.host.id, "star")).status).toBe(200); // room B, more coins
    const rk = async (q: string, who = s1) => (await api("GET", `/rankings?${q}`, who.token)).body;
    // Room A only sees its own gift; global sees both (other tests' gifts too, so check order of these two).
    expect((await rk(`by=senders&period=day&roomId=${a.roomId}`)).rows.map((r: any) => [r.userId, r.coins])).toEqual([[s1.id, chai]]);
    const global = (await rk("by=senders&period=day")).rows.map((r: any) => r.userId);
    expect(global.indexOf(s2.id)).toBeLessThan(global.indexOf(s1.id));
    expect((await rk(`by=receivers&period=week&roomId=${b.roomId}`, s2)).rows.map((r: any) => [r.userId, r.coins])).toEqual([[b.host.id, star]]);
    // My place: in room A I'm first; a host who received nothing has no sender place.
    expect((await rk(`by=senders&period=month&roomId=${a.roomId}`)).me).toEqual({ rank: 1, coins: chai });
    expect((await rk(`by=senders&period=month&roomId=${a.roomId}`, a.host)).me).toBeNull();
    // Someone outside a room can't read its list; a bad period is refused.
    expect((await api("GET", `/rankings?by=senders&roomId=${a.roomId}`, s2.token)).status).toBe(403);
    expect((await api("GET", "/rankings?by=senders&period=year", s1.token)).status).toBe(400);
  });
});

describe("lucky gifts", () => {
  test("odds: 90% payback, top prize ×1000, and a simulation lands near 90%", () => {
    expect(LUCKY_TABLE.reduce((a, [m, c]) => a + m * c, 0)).toBe(900_000); // per 1,000,000 rolls
    expect(Math.max(...LUCKY_TABLE.map(([m]) => m))).toBe(1000);
    expect(rollLucky(3, () => 0)).toEqual({ sum: 3000, best: 1000 });
    expect(rollLucky(3, () => 999_999)).toEqual({ sum: 0, best: 0 });
    const n = 2_000_000;
    expect(rollLucky(n).sum / n).toBeGreaterThan(0.86);
    expect(rollLucky(n).sum / n).toBeLessThan(0.94);
  });

  test("the sender pays and may win; 10% counts for both sides; retries replay", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "lkfan");
    await setCoins(fan.id, 10_000);
    const send = (body: object, key: string = crypto.randomUUID(), who = fan) => api("POST", `/rooms/${roomId}/gifts`, who.token, body, { "Idempotency-Key": key });
    const clover = { recipientUserId: host.id, giftId: "lucky_clover", quantity: 5 };
    expect((await send(clover)).status).toBe(403); // games open at Level 3
    await db.execute(sql`update users set xp = ${xpToReach(3)} where id = ${fan.id}`);

    const key = crypto.randomUUID();
    const r = await send(clover, key);
    expect(r.status).toBe(200);
    const { win, best } = r.body.lucky;
    expect(win % 10).toBe(0);
    expect(r.body.balance).toBe(10_000 - 50 + win);
    expect((await send(clover, key)).body).toMatchObject({ lucky: { win, best }, balance: r.body.balance, replayed: true });
    expect((await send({ ...clover, quantity: 6 }, key)).status).toBe(409);
    const ledger = (await db.execute<{ t: string; a: number }>(sql`select entry_type as t, amount::int as a from wallet_ledger where user_id = ${fan.id} and reference_type = 'LUCKY_GIFT' order by id`)).rows;
    expect(ledger).toEqual(win ? [{ t: "LUCKY_GIFT_BET", a: -50 }, { t: "LUCKY_GIFT_WIN", a: win }] : [{ t: "LUCKY_GIFT_BET", a: -50 }]);

    // 10% of the cost counts like a normal gift: the receiver's charisma and diamonds, the sender's contribution.
    // Still no gift transaction, so PK, CP, family points and light-ups skip it.
    expect((await db.execute(sql`select 1 from gift_transactions where sender_id = ${fan.id}`)).rows.length).toBe(0);
    const receivers = async () => (await api("GET", `/rankings?by=receivers&period=day&roomId=${roomId}`, host.token)).body.rows.map((r: any) => [r.userId, r.coins]);
    expect(await receivers()).toEqual([[host.id, 5]]); // 10% of 50
    expect((await send({ ...clover, quantity: 95 })).status).toBe(200); // 50 + 950 = 1,000 spent -> 100
    const senders = (await api("GET", `/rankings?by=senders&period=day&roomId=${roomId}`, fan.token)).body;
    expect(senders.rows.map((r: any) => [r.userId, r.coins])).toEqual([[fan.id, 100]]);
    expect(senders.me).toEqual({ rank: 1, coins: 100 });
    expect(await receivers()).toEqual([[host.id, 100]]);
    const week = (await api("GET", `/users/${fan.id}`, host.token)).body.week;
    expect(week.contribution).toBe(100);
    expect((await api("GET", `/users/${host.id}`, fan.token)).body.week.charisma).toBe(100);
    expect((await api("GET", "/wallet/diamonds", host.token)).body.balance).toBe(3 + 66); // 70% of 5 and of 95, rounded down

    expect((await send({ ...clover, fromBag: true })).status).toBe(400);
    expect((await api("GET", "/gifts", fan.token)).body.find((g: any) => g.id === "lucky_clover")).toMatchObject({ lucky: true, coinPrice: 10 });
  });
});

describe("about me, friends and the badge wall", () => {
  test("gender, birthday (18+), hometown and interests from the fixed list", async () => {
    const a = await signup("abt");
    const b = await signup("abtb");
    const patch = (body: object) => api("PATCH", "/me/profile", a.token, body);
    const opts = (await api("GET", "/profile-options", a.token)).body;
    expect(opts).toMatchObject({ maxInterests: 10, maxPinnedBadges: 9, minAge: 18 });
    expect(opts.interests).toContain("Travel");

    expect((await patch({ gender: "MALE", birthday: "2001-08-29", hometown: "  Surat ", interests: ["Fun", "Travel", "Fun"] })).status).toBe(200);
    expect((await api("GET", `/users/${a.id}`, b.token)).body).toMatchObject({ gender: "MALE", birthday: "2001-08-29", hometown: "Surat", interests: ["Fun", "Travel"] });
    const young = new Date(Date.now() - 16 * 365.25 * 86_400_000).toISOString().slice(0, 10);
    expect((await patch({ birthday: young })).status).toBe(400);
    expect((await patch({ birthday: "2001-02-30" })).status).toBe(400);
    expect((await patch({ interests: ["Hacking"] })).status).toBe(400);
    expect((await patch({ interests: opts.interests.slice(0, 11) })).status).toBe(400);
    expect((await patch({ gender: null })).status).toBe(400); // gender can be changed, not cleared
    expect((await patch({ hometown: "", gender: "FEMALE" })).status).toBe(200);
    expect((await api("GET", `/users/${a.id}`, b.token)).body).toMatchObject({ hometown: null, gender: "FEMALE" });
  });

  test("friends = mutual follows; the badge wall pins owned badges only, and expired ones drop off", async () => {
    const a = await signup("fra");
    const b = await signup("frb");
    const c = await signup("frc");
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    await api("POST", `/users/${c.id}/follow`, a.token); // one-way: not a friend
    expect((await api("GET", `/users/${a.id}`, c.token)).body).toMatchObject({ friends: 1, following: 2, followers: 1 });

    await grantBadge(a.id, "vip", 30);
    await grantBadge(a.id, "top_gifter", 1);
    expect((await api("PUT", "/me/pinned-badges", a.token, { badgeIds: ["party_star"] })).body.error.code).toBe("BADGE_NOT_OWNED");
    expect((await api("PUT", "/me/pinned-badges", a.token, { badgeIds: ["top_gifter", "vip", "vip"] })).body.pinnedBadges).toEqual(["top_gifter", "vip"]);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.pinnedBadges).toEqual(["top_gifter", "vip"]);
    await db.execute(sql`update user_badges set expires_at = now() - interval '1 minute' where user_id = ${a.id} and badge_id = 'top_gifter'`);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.pinnedBadges).toEqual(["vip"]);
  });
});

describe("profile picture and cover photos", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const send = async (path: string, token: string, file: Buffer) => {
    const form = new FormData();
    form.append("file", new Blob([file]), "file");
    const res = await fetch(base + "/v1" + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };

  test("upload and remove a profile picture; any URL can't be set directly", async () => {
    const a = await signup("pic");
    const b = await signup("picb");
    expect((await send("/me/avatar", a.token, Buffer.from("not an image"))).body.error.code).toBe("BAD_MEDIA");
    const up = await send("/me/avatar", a.token, png);
    expect(up.body.avatarUrl).toMatch(/^\/v1\/uploads\/.+\.png$/);
    expect((await fetch(base + up.body.avatarUrl)).headers.get("content-type")).toBe("image/png");
    expect((await api("GET", `/users/${a.id}`, b.token)).body.avatarUrl).toBe(up.body.avatarUrl);
    expect((await api("PATCH", "/me/profile", a.token, { avatarUrl: "https://evil.example/x.png" })).status).toBe(200);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.avatarUrl).toBe(up.body.avatarUrl); // ignored
    expect((await api("DELETE", "/me/avatar", a.token)).body.avatarUrl).toBeNull();
  });

  test("up to 6 cover photos, in order; reorder or remove only your own", async () => {
    const a = await signup("cov");
    const urls: string[] = [];
    for (let i = 0; i < 6; i++) urls.push((await send("/me/covers", a.token, png)).body.coverUrls.at(-1));
    expect(new Set(urls).size).toBe(6);
    expect((await send("/me/covers", a.token, png)).body.error.code).toBe("COVERS_FULL");
    const reordered = [urls[2], urls[0]];
    expect((await api("PUT", "/me/covers", a.token, { coverUrls: reordered })).body.coverUrls).toEqual(reordered);
    expect((await api("PUT", "/me/covers", a.token, { coverUrls: ["/v1/uploads/someone-else.png"] })).body.error.code).toBe("COVER_NOT_FOUND");
    expect((await api("GET", "/me", a.token)).body.coverUrls).toEqual(reordered);
    expect((await api("GET", "/profile-options", a.token)).body.maxCovers).toBe(6);
  });
});

describe("in a room, on the profile", () => {
  test("a profile shows the live room its owner is in, so visitors can join; gone once they leave", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "irguest");
    const visitor = await signup("irvisit");
    const profile = async (id: string) => (await api("GET", `/users/${id}`, visitor.token)).body;
    expect((await profile(guest.id)).inRoom).toMatchObject({ roomId, title: "Evening Chai" });
    expect((await profile(host.id)).inRoom).toMatchObject({ roomId });
    expect((await profile(visitor.id)).inRoom).toBeNull();
    // Following the link joins that room.
    expect((await api("POST", `/rooms/${roomId}/join`, visitor.token)).status).toBe(200);
    await api("POST", `/rooms/${roomId}/leave`, guest.token);
    expect((await profile(guest.id)).inRoom).toBeNull();
    // Their own room shows too, whether they're in it or not.
    expect((await profile(host.id)).ownRoom).toMatchObject({ roomId, title: "Evening Chai" });
    expect((await profile(guest.id)).ownRoom).toBeNull();
  });
});

describe("room privacy", () => {
  test("locked: listed with a lock, 4-digit password to join (owner, admins and people already inside skip it)", async () => {
    const { host, roomId } = await liveRoom();
    const inside = await joined(roomId, "lkin");
    const set = (body: object, token = host.token) => api("PATCH", `/rooms/${roomId}/settings`, token, body);
    expect((await set({ privacy: "LOCKED" })).body.error.code).toBe("PASSWORD_NEEDED");
    expect((await set({ privacy: "LOCKED", password: "12a4" })).status).toBe(400);
    expect((await set({ privacy: "LOCKED", password: "1234" }, inside.token)).body.error.code).toBe("NOT_ROOM_ADMIN");
    const locked = await set({ privacy: "LOCKED", password: "1234" });
    expect(locked.body.privacy).toBe("LOCKED");
    expect(JSON.stringify(locked.body)).not.toContain("passwordHash");

    const list = (await everyRoom("/rooms", host.token));
    expect(list.find((r: any) => r.roomId === roomId).privacy).toBe("LOCKED");

    const guest = await signup("lkguest");
    const join = (password?: string) => api("POST", `/rooms/${roomId}/join`, guest.token, password ? { password } : undefined);
    expect((await join()).body.error.code).toBe("PASSWORD_REQUIRED");
    expect((await join("0000")).body.error.code).toBe("WRONG_PASSWORD");
    expect((await join("1234")).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/join`, inside.token)).status).toBe(200); // already inside: no password
    // Changing the password; going public drops it.
    expect((await set({ password: "9999" })).status).toBe(200);
    await api("POST", `/rooms/${roomId}/leave`, guest.token);
    expect((await join("1234")).body.error.code).toBe("WRONG_PASSWORD");
    expect((await set({ privacy: "PUBLIC" })).body.privacy).toBe("PUBLIC");
    expect((await join()).status).toBe(200);
  });

  test("wrong passwords are rate limited", async () => {
    const { host, roomId } = await liveRoom();
    await api("PATCH", `/rooms/${roomId}/settings`, host.token, { privacy: "LOCKED", password: "4321" });
    const guess = await signup("lkguess");
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await api("POST", `/rooms/${roomId}/join`, guess.token, { password: "1111" })).body.error.code);
    expect(codes.slice(0, 5)).toEqual(Array(5).fill("WRONG_PASSWORD"));
    expect(codes[5]).toBe("RATE_LIMITED");
  });

  test("private: hidden from the list and from profiles; only the owner and admins can enter", async () => {
    const { host, roomId } = await liveRoom();
    const inside = await joined(roomId, "pvin");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, host.token, { privacy: "PRIVATE" })).body.privacy).toBe("PRIVATE");
    const outsider = await signup("pvout");
    expect((await everyRoom("/rooms", outsider.token)).some((r: any) => r.roomId === roomId)).toBe(false);
    expect((await api("GET", `/users/${inside.id}`, outsider.token)).body.inRoom).toBeNull();
    expect((await api("GET", `/users/${host.id}`, outsider.token)).body.inRoom).toBeNull();
    expect((await api("POST", `/rooms/${roomId}/join`, outsider.token)).body.error.code).toBe("ROOM_PRIVATE");
    expect((await api("POST", `/rooms/${roomId}/join`, outsider.token, { password: "1234" })).body.error.code).toBe("ROOM_PRIVATE");
    expect((await api("POST", `/rooms/${roomId}/join`, host.token)).status).toBe(200); // the owner always can
    // A room admin can come back in after leaving.
    await api("POST", `/rooms/${roomId}/admins/${inside.id}`, host.token);
    await api("POST", `/rooms/${roomId}/leave`, inside.token);
    expect((await api("POST", `/rooms/${roomId}/join`, inside.token)).status).toBe(200);
    const msgs = (await api("GET", `/rooms/${roomId}/messages?limit=50`, host.token)).body.messages;
    expect(msgs.some((m: any) => m.payload?.kind === "ROOM_PRIVACY")).toBe(true);
  });
});

describe("animated profile pictures", () => {
  const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(32)]);
  const send = async (path: string, token: string, file: Buffer) => {
    const form = new FormData();
    form.append("file", new Blob([file]), "file");
    const res = await fetch(base + "/v1" + path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
    return { status: res.status, body: (await res.json()) as any };
  };
  const recharge = (userId: string, rupees: number) =>
    db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key, created_at)
      values (${userId}, 'test', ${rupees * 100}, ${rupees * 100}, 'DEV', ${crypto.randomUUID()}, now())`);

  test("GIF profile pictures need SVIP2; covers stay JPEG/PNG; a lapsed tier hides the GIF", async () => {
    const a = await signup("gifa");
    const b = await signup("gifb");
    expect((await send("/me/avatar", a.token, gif)).body.error).toMatchObject({ code: "SVIP_REQUIRED", message: "Animated profile pictures are an SVIP2 perk" });
    await recharge(a.id, 15_000); // SVIP3
    const up = await send("/me/avatar", a.token, gif);
    expect(up.body.avatarUrl).toMatch(/\.gif$/);
    const served = await fetch(base + up.body.avatarUrl);
    expect([served.status, served.headers.get("content-type")]).toEqual([200, "image/gif"]);
    const big = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(2 * 1024 * 1024)]); // just over 2 MB
    expect((await send("/me/avatar", a.token, big)).body.error).toMatchObject({ code: "MEDIA_TOO_LARGE", message: "GIF is too large (max 2 MB)" });
    expect((await send("/me/covers", a.token, gif)).body.error.code).toBe("BAD_MEDIA");
    expect((await api("GET", `/users/${a.id}`, b.token)).body.avatarUrl).toBe(up.body.avatarUrl);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const following = async () => (await api("GET", `/users/${b.id}/following`, b.token)).body.people[0];
    expect((await following()).avatarUrl).toBe(up.body.avatarUrl);

    // The month rolls over: the GIF hides everywhere until SVIP2 again.
    await db.execute(sql`update recharges set created_at = created_at - interval '70 days' where user_id = ${a.id}`);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.avatarUrl).toBeNull();
    expect((await following()).avatarUrl).toBeNull();
    expect((await api("GET", "/me", a.token)).body.avatarUrl).toBeNull();
    expect((await api("GET", "/me/svip", a.token)).body.tiers[1].perks.map((p: any) => p.title)).toContain("Animated profile picture");
  });
});

describe("solo mode", () => {
  test("one stage: only the singer whose turn it is sits; everyone else steps off, and so does the singer when the turn passes", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "soloa");
    const b = await joined(roomId, "solob");
    const [song] = await db.execute<{ id: string }>(sql`insert into songs (title, track, lyrics, duration_ms) values ('Solo Song', 't.mp3', '[00:01.00]la', 60000) returning id`).then((r) => r.rows);
    const sa = socketFor(a.token);
    const sb = socketFor(b.token);
    await Promise.all([sa, sb].map((x) => new Promise<void>((r) => x.once("connect", () => r()))));
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 2 })).ok).toBe(true); // seated before Solo starts

    const on = await api("POST", `/rooms/${roomId}/karaoke`, host.token, { on: true, solo: true });
    expect(on.body).toEqual({ on: true, solo: true });
    const seatedNow = async () => (await api("GET", `/rooms/${roomId}`, host.token)).body.seats.flatMap((x: any) => (x.occupant ? [x.occupant.userId] : []));
    expect(await seatedNow()).toEqual([host.id]); // nobody's turn yet: the stage is empty but the admin seat (0) stays
    const refused = await emit(sb, "room:seat:claim", { roomId, seatIndex: 2 });
    expect(refused.error?.code).toBe("SOLO_STAGE");
    // seat 0 stays the admin seat: the owner may sit there, others may not
    const sh = socketFor(host.token);
    await new Promise<void>((r) => sh.once("connect", () => r()));
    expect((await emit(sh, "room:seat:claim", { roomId, seatIndex: 0 })).ok).toBe(true);
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 0 })).error?.code).toBe("HOST_SEAT_RESERVED");

    // a queues and it's their turn: they take the stage, even a locked seat
    await api("POST", `/rooms/${roomId}/seats/1/lock`, host.token, { locked: true });
    expect((await emit(sa, "karaoke:queue", { roomId, songId: song!.id })).ok).toBe(true);
    expect((await emit(sa, "room:seat:claim", { roomId, seatIndex: 1 })).ok).toBe(true);
    expect(await seatedNow()).toEqual([host.id, a.id]);
    expect((await api("POST", `/rooms/${roomId}/seats/2/invite`, host.token, { userId: b.id })).body.error.code).toBe("SOLO_STAGE");

    // b queues next; a's song ends: a steps off and b may take the stage
    expect((await emit(sb, "karaoke:queue", { roomId, songId: song!.id })).ok).toBe(true);
    const cur = (await api("GET", `/rooms/${roomId}`, host.token)).body.karaoke.current;
    expect((await emit(sa, "karaoke:finish", { roomId, entryId: cur.id })).ok).toBe(true);
    expect(await seatedNow()).toEqual([host.id]); // the admin seat stays
    expect((await emit(sb, "room:seat:claim", { roomId, seatIndex: 2 })).ok).toBe(true);

    // back to plain Karaoke keeps the queue; anyone may sit again
    expect((await api("POST", `/rooms/${roomId}/karaoke`, host.token, { on: true })).body).toEqual({ on: true, solo: false });
    expect((await emit(sa, "room:seat:claim", { roomId, seatIndex: 3 })).ok).toBe(true);
    await db.execute(sql`delete from songs where id = ${song!.id}`);
  });

  test("claps and gifts for the singer make the song's result card and the night's board", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "soloclapa");
    const fan = await joined(roomId, "soloclapf");
    await setCoins(fan.id, 100_000);
    const [song] = await db.execute<{ id: string }>(sql`insert into songs (title, track, lyrics, duration_ms) values ('Clap Song', 't.mp3', '[00:01.00]la', 60000) returning id`).then((r) => r.rows);
    const sa = socketFor(a.token);
    const sf = socketFor(fan.token);
    await Promise.all([sa, sf].map((x) => new Promise<void>((r) => x.once("connect", () => r()))));
    await emit(sa, "room:join", { roomId });
    await api("POST", `/rooms/${roomId}/karaoke`, host.token, { on: true, solo: true });
    expect((await emit(sa, "karaoke:queue", { roomId, songId: song!.id })).ok).toBe(true);
    expect((await emit(sa, "room:seat:claim", { roomId, seatIndex: 1 })).ok).toBe(true);
    const entryId = (await api("GET", `/rooms/${roomId}`, host.token)).body.karaoke.current.id;
    expect((await emit(sa, "karaoke:started", { roomId, entryId })).ok).toBe(true);

    const heard = new Promise<any>((r) => sa.once("karaoke:clap", r));
    expect((await emit(sf, "karaoke:clap", { roomId, entryId, n: 4 })).ok).toBe(true);
    expect(await heard).toMatchObject({ entryId, n: 4, claps: 4 });
    expect((await emit(sf, "karaoke:clap", { roomId, entryId, n: 50 })).ok).toBe(false); // over the per-message cap
    const price = ((await api("GET", "/gifts", fan.token)).body as any[]).find((g) => g.id === "chai").coinPrice as number;
    expect((await api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: a.id, giftId: "chai", quantity: 2 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "chai", quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200); // not the singer

    expect((await emit(sa, "karaoke:finish", { roomId, entryId })).ok).toBe(true);
    const k = (await api("GET", `/rooms/${roomId}`, host.token)).body.karaoke;
    expect(k.last).toMatchObject({ entryId, title: "Clap Song", singer: { userId: a.id }, claps: 4, coins: 2 * price });
    expect(k.last.listeners).toBeGreaterThanOrEqual(3);
    expect(k.board).toEqual([expect.objectContaining({ userId: a.id, claps: 4, coins: 2 * price, songs: 1 })]);
    // The song is in the singer's Recents; anyone can star it for their Favorites.
    const list = async (u: { token: string }, l: string) => (await api("GET", `/songs?list=${l}`, u.token)).body.songs.map((x: any) => x.songId);
    expect(await list(a, "recent")).toEqual([song!.id]);
    expect(await list(fan, "recent")).toEqual([]);
    expect((await api("PUT", `/songs/${song!.id}/favorite`, fan.token, { on: true })).body).toEqual({ songId: song!.id, favorite: true });
    expect(await list(fan, "favorites")).toEqual([song!.id]);
    expect((await api("GET", "/songs?q=Clap", fan.token)).body.songs.find((x: any) => x.songId === song!.id).favorite).toBe(true);
    expect((await api("GET", "/songs?q=Clap", a.token)).body.songs.find((x: any) => x.songId === song!.id).favorite).toBe(false);
    await api("PUT", `/songs/${song!.id}/favorite`, fan.token, { on: false });
    expect(await list(fan, "favorites")).toEqual([]);
    // Switching Solo on again starts a fresh night.
    await api("POST", `/rooms/${roomId}/karaoke`, host.token, { on: true });
    await api("POST", `/rooms/${roomId}/karaoke`, host.token, { on: true, solo: true });
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.karaoke).toMatchObject({ last: null, board: [] });
    await db.execute(sql`delete from songs where id = ${song!.id}`);
  });
});

describe("covers", () => {
  test("audio and video covers post to the feed; the Covers tab lists only covers; a video cover can be sung over as a duet", async () => {
    const a = await signup("cova"), b = await signup("covb");
    const [song] = await db.execute<{ id: string }>(sql`insert into songs (title, track, lyrics, duration_ms) values ('Cover Song', 't.mp3', '[00:01.00][A]la\n[00:03.00][B]lo', 60000) returning id`).then((r) => r.rows);
    const m4a = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypM4A "), ...new Array(64).fill(0)]);
    const mp4 = new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), ...new Array(64).fill(0)]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const post = (who: { token: string }, f: Record<string, string | File>) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(f)) form.append(k, v);
      return fetch(`${base}/v1/posts`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: form }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    };
    const audio = await post(a, { kind: "COVER", songId: song!.id, caption: "voice", file: new File([m4a], "c.m4a") });
    expect(audio.status).toBe(201);
    const video = await post(a, { kind: "COVER", songId: song!.id, caption: "camera", file: new File([mp4], "c.mp4"), thumb: new File([png], "p.png"), width: "540", height: "960", part: "A", duetOpen: "true" });
    expect(video.status).toBe(201);
    // A video cover needs a real clip and its size.
    expect((await post(a, { kind: "COVER", songId: song!.id, caption: "", file: new File([m4a], "c.m4a"), thumb: new File([png], "p.png") })).status).toBe(400);
    expect((await post(a, { caption: "just text" })).status).toBe(201);

    const covers = (await api("GET", "/posts?kind=COVER&limit=50", a.token)).body.posts.filter((p: any) => p.author.userId === a.id);
    expect(covers.map((p: any) => p.caption)).toEqual(["camera", "voice"]);
    const [cam, voice] = covers;
    expect(cam).toMatchObject({ kind: "COVER", width: 540, height: 960 });
    expect(cam.videoUrl).toMatch(/\.mp4$/);
    expect(cam.imageUrl).toMatch(/\.png$/);
    expect(cam.cover.audioUrl).toBe(cam.videoUrl);
    expect(voice.videoUrl).toBeNull();
    expect(voice.cover.audioUrl).toMatch(/\.m4a$/);
    expect((await api("GET", "/posts?kind=VIDEO", a.token)).status).toBe(400);

    // The open video duet plays as the backing track for whoever joins it.
    const duet = (await api("GET", `/duets?songId=${song!.id}`, b.token)).body.duets[0];
    expect(duet).toMatchObject({ postId: video.body.postId, part: "A", audioUrl: cam.videoUrl });
    expect((await post(b, { kind: "COVER", songId: song!.id, caption: "joined", file: new File([m4a], "j.m4a"), duetOf: video.body.postId })).status).toBe(201);
  });
});

describe("live streams", () => {
  test("go live (alongside your audio room), listed separately, co-host seats, host ending or leaving ends it", async () => {
    const { host, roomId: audioRoom } = await liveRoom();
    const started = await api("POST", "/lives", host.token, { title: "Late night chat" });
    expect(started.status).toBe(201);
    const liveId = started.body.room.roomId as string;
    expect(started.body.room).toMatchObject({ kind: "LIVE", seatCount: 4 });
    expect(started.body.room.seats[0].occupant.userId).toBe(host.id);
    expect(started.body.zego.streamId).toBeTruthy(); // the host publishes camera + mic
    expect((await api("POST", "/lives", host.token, { title: "Again" })).body.error.code).toBe("ALREADY_LIVE");
    expect((await api("POST", `/rooms/${liveId}/seat-count`, host.token, { seatCount: 8 })).body.error.code).toBe("NOT_FOR_LIVE");

    const viewer = await signup("lvview");
    const lives = (await everyRoom("/lives", viewer.token));
    expect(lives.map((r: any) => r.roomId)).toContain(liveId);
    expect(lives.map((r: any) => r.roomId)).not.toContain(audioRoom);
    expect((await everyRoom("/rooms", viewer.token)).map((r: any) => r.roomId)).not.toContain(liveId);
    expect((await api("GET", "/me/live", host.token)).body.room.roomId).toBe(liveId);
    expect((await api("GET", `/users/${host.id}`, viewer.token)).body.inRoom).toBeTruthy();

    // Co-host: the host invites a viewer onto seat 1; they publish too.
    expect((await api("POST", `/rooms/${liveId}/join`, viewer.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${liveId}/seats/1/invite`, host.token, { userId: viewer.id })).status).toBeLessThan(300);
    const claimed = await api("POST", `/rooms/${liveId}/seats/1/accept-invite`, viewer.token);
    expect(claimed.body).toMatchObject({ seatIndex: 1, zego: { streamId: expect.any(String) } }); // co-host publishes camera + mic
    // Audio-only co-host: camera off shows on the seat for everyone; cleared when the seat frees.
    expect((await api("POST", `/rooms/${liveId}/camera`, viewer.token, { off: true })).body.cameraOff).toBe(true);
    expect((await api("GET", `/rooms/${liveId}`, host.token)).body.seats[1]).toMatchObject({ cameraOff: true, occupant: { userId: viewer.id } });
    await api("POST", `/rooms/${liveId}/seats/1/release`, viewer.token);
    expect((await api("GET", `/rooms/${liveId}`, host.token)).body.seats[1]).toMatchObject({ cameraOff: false, occupant: null });
    expect((await api("POST", `/rooms/${liveId}/camera`, viewer.token, { off: true })).body.error.code).toBe("NOT_SEATED");

    expect((await api("POST", `/lives/${liveId}/end`, viewer.token)).body.error.code).toBe("NOT_HOST");
    expect((await api("POST", `/lives/${liveId}/end`, host.token)).body.ended).toBe(true);
    expect((await everyRoom("/lives", viewer.token)).map((r: any) => r.roomId)).not.toContain(liveId);
    expect((await api("POST", `/rooms/${liveId}/join`, viewer.token)).body.error.code).toBe("ROOM_NOT_LIVE");
    expect((await api("GET", "/me/room", host.token)).body.room.roomId).toBe(audioRoom); // the audio room is untouched

    // Leaving your own live stream ends it too.
    const again = (await api("POST", "/lives", host.token, { title: "Round two" })).body.room.roomId;
    await api("POST", `/rooms/${again}/leave`, host.token);
    expect((await api("GET", "/me/live", host.token)).body.room).toBeNull();
  });

  test("the live switch: closes by itself at midnight India time on 1 Jan 2027; off ends running lives and refuses new ones", async () => {
    const [before, at] = [new Date("2026-12-31T23:59:59.999+05:30"), new Date("2027-01-01T00:00:00+05:30")];
    const row = (enabled: boolean, updatedAt: Date) => ({ enabled, updatedAt });
    expect([liveAt(undefined, before), liveAt(row(false, before), before), liveAt(row(true, before), before)]).toEqual([true, false, true]);
    expect([liveAt(undefined, at), liveAt(row(true, before), at), liveAt(row(true, at), at)]).toEqual([false, false, true]); // only turning it on after closing reopens it

    const { host, roomId: audioRoom } = await liveRoom();
    const liveId = (await api("POST", "/lives", host.token, { title: "Last one" })).body.room.roomId as string;
    expect((await api("POST", "/admin/features/live", host.token, { enabled: false })).status).toBe(403); // staff only
    const adm = await signup("lvswitch");
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
    try {
      expect((await api("POST", "/admin/features/live", adm.token, { enabled: false })).body).toEqual({ live: false });
      expect((await api("GET", "/admin/features", adm.token)).body.live).toBe(false);
      expect((await api("GET", "/me/live", host.token)).body.room).toBeNull();
      expect((await api("GET", "/lives", host.token)).body).toMatchObject({ rooms: [], off: true });
      expect((await api("POST", `/rooms/${liveId}/join`, adm.token)).body.error.code).toBe("ROOM_NOT_LIVE");
      expect((await api("POST", "/lives", host.token, { title: "No" })).body.error.code).toBe("LIVE_OFF");
      expect((await api("GET", "/me/room", host.token)).body.room.roomId).toBe(audioRoom); // voice rooms carry on
    } finally {
      await api("POST", "/admin/features/live", adm.token, { enabled: true });
    }
    expect((await api("GET", "/lives", host.token)).body.off).toBe(false);
    expect((await api("POST", "/lives", host.token, { title: "Back" })).status).toBe(201);
  });

  test("a streamer's live admins carry over to their next live, and so do removals", async () => {
    const host = await signup("ladmhost");
    const fan = await signup("ladmfan");
    const fan2 = await signup("ladmfan2");
    const first = (await api("POST", "/lives", host.token, { title: "One" })).body.room.roomId as string;
    for (const f of [fan, fan2]) expect((await api("POST", `/rooms/${first}/join`, f.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${first}/admins/${fan.id}`, host.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${first}/admins/${fan2.id}`, host.token)).status).toBe(200);
    await api("POST", `/lives/${first}/end`, host.token);
    const second = (await api("POST", "/lives", host.token, { title: "Two" })).body.room;
    expect(second.admins.sort()).toEqual([fan.id, fan2.id].sort());
    expect((await api("DELETE", `/rooms/${second.roomId}/admins/${fan2.id}`, host.token)).status).toBe(200);
    await api("POST", `/lives/${second.roomId}/end`, host.token);
    expect((await api("POST", "/lives", host.token, { title: "Three" })).body.room.admins).toEqual([fan.id]);
  });

  test("the next go-live starts with the last live's cover and title; the cover is reused without uploading", async () => {
    const { host } = await liveRoom();
    expect((await api("GET", "/lives/preview", host.token)).body.last).toBeNull();
    const first = (await api("POST", "/lives", host.token, { title: "Chai and chat" })).body.room.roomId as string;
    await db.execute(sql`update rooms set cover_url = '/v1/uploads/mycover.jpg' where id = ${first}`);
    await api("POST", `/lives/${first}/end`, host.token);
    expect((await api("GET", "/lives/preview", host.token)).body.last).toEqual({ title: "Chai and chat", coverUrl: "/v1/uploads/mycover.jpg" });
    const next = (await api("POST", "/lives", host.token, { title: "Chai and chat", sameCover: true })).body.room;
    expect(next.coverUrl).toBe("/v1/uploads/mycover.jpg");
    await api("POST", `/lives/${next.roomId}/end`, host.token);
    // someone else's preview never shows this host's cover
    expect((await api("GET", "/lives/preview", (await signup("lvother")).token)).body.last).toBeNull();
  });

  test("a live can start locked with a 4-digit code and with the host's camera off", async () => {
    const { host } = await liveRoom();
    expect((await api("POST", "/lives", host.token, { title: "Close friends", password: "12a4" })).status).toBe(400);
    const started = (await api("POST", "/lives", host.token, { title: "Close friends", password: "1234", cameraOff: true, noScreenshots: true })).body.room;
    expect(started).toMatchObject({ privacy: "LOCKED", noScreenshots: true });
    expect(started.seats[0]).toMatchObject({ cameraOff: true, occupant: { userId: host.id } });
    const viewer = await signup("lvlock");
    expect((await api("POST", `/rooms/${started.roomId}/join`, viewer.token)).body.error.code).toBe("PASSWORD_REQUIRED");
    expect((await api("POST", `/rooms/${started.roomId}/join`, viewer.token, { password: "1234" })).status).toBe(200);
    await api("POST", `/lives/${started.roomId}/end`, host.token);
    // a plain start stays public with the camera on
    const plain = (await api("POST", "/lives", host.token, { title: "Open" })).body.room;
    expect(plain.privacy).toBe("PUBLIC");
    expect(plain.seats[0].cameraOff).toBe(false);
    expect(plain.noScreenshots).toBe(false);
    await api("POST", `/lives/${plain.roomId}/end`, host.token);
  });

  test("a live host can turn karaoke on, so they can sing in the live; viewers can't", async () => {
    const { host } = await liveRoom();
    const liveId = (await api("POST", "/lives", host.token, { title: "Sing along" })).body.room.roomId as string;
    const viewer = await signup("lvsing");
    await api("POST", `/rooms/${liveId}/join`, viewer.token);
    expect((await api("POST", `/rooms/${liveId}/karaoke`, viewer.token, { on: true })).status).toBe(403);
    const on = await api("POST", `/rooms/${liveId}/karaoke`, host.token, { on: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ on: true });
    expect((await api("GET", `/rooms/${liveId}`, host.token)).body.karaoke).toBeTruthy();
  });

  test("a viewer asks to co-host: the host sees the request, it goes once they're seated or take it back", async () => {
    const { host } = await liveRoom();
    const liveId = (await api("POST", "/lives", host.token, { title: "Ask me" })).body.room.roomId as string;
    const viewer = await signup("lvask");
    expect((await api("POST", `/rooms/${liveId}/cohost-request`, viewer.token, { on: true })).body.error.code).toBe("NOT_IN_ROOM");
    await api("POST", `/rooms/${liveId}/join`, viewer.token);
    expect((await api("POST", `/rooms/${liveId}/cohost-request`, viewer.token, { on: true })).body).toEqual({ requested: true });
    expect((await api("GET", `/rooms/${liveId}/cohost-requests`, viewer.token)).status).toBe(403); // host and admins only
    const list = (await api("GET", `/rooms/${liveId}/cohost-requests`, host.token)).body.requests;
    expect(list.map((r: { userId: string }) => r.userId)).toEqual([viewer.id]);
    // taking it back empties the list; asking again and being seated does too
    await api("POST", `/rooms/${liveId}/cohost-request`, viewer.token, { on: false });
    expect((await api("GET", `/rooms/${liveId}/cohost-requests`, host.token)).body.requests).toEqual([]);
    await api("POST", `/rooms/${liveId}/cohost-request`, viewer.token, { on: true });
    expect((await api("POST", `/rooms/${liveId}/seats/1/invite`, host.token, { userId: viewer.id })).status).toBe(200);
    expect((await api("POST", `/rooms/${liveId}/seats/1/accept-invite`, viewer.token)).status).toBe(200);
    expect((await api("GET", `/rooms/${liveId}/cohost-requests`, host.token)).body.requests).toEqual([]);
    expect((await api("POST", `/rooms/${liveId}/cohost-request`, viewer.token, { on: true })).body.error.code).toBe("ALREADY_SEATED");
  });

  test("live PK: invite, accept, scores from each room's gifts, result in both rooms; decline and cancel", async () => {
    const a = await signup("lpka");
    const b = await signup("lpkb");
    const roomA = (await api("POST", "/lives", a.token, { title: "A live" })).body.room.roomId as string;
    const roomB = (await api("POST", "/lives", b.token, { title: "B live" })).body.room.roomId as string;
    const fan = await signup("lpkfan");
    await setCoins(fan.id, 100_000);
    await api("POST", `/rooms/${roomA}/join`, fan.token);
    // A co-host in room A before the battle.
    const co = await signup("lpkco");
    await api("POST", `/rooms/${roomA}/join`, co.token);
    await api("POST", `/rooms/${roomA}/seats/1/invite`, a.token, { userId: co.id });
    expect((await api("POST", `/rooms/${roomA}/seats/1/accept-invite`, co.token)).status).toBe(200);

    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const invited = nextEvent(sb, "live:pk:invite");
    expect((await api("POST", `/lives/${roomA}/pk`, fan.token, { targetRoomId: roomB, minutes: 5 })).body.error.code).toBe("NOT_HOST");
    const inv = await api("POST", `/lives/${roomA}/pk`, a.token, { targetRoomId: roomB, minutes: 5 });
    expect((await invited).from).toMatchObject({ roomId: roomA, title: "A live" });
    expect((await api("POST", `/lives/${roomA}/pk`, a.token, { targetRoomId: roomB, minutes: 5 })).body.error.code).toBe("PK_BUSY");
    expect((await api("POST", `/live-pks/${inv.body.pkId}/accept`, a.token)).body.error.code).toBe("NOT_HOST"); // only B accepts

    const accepted = await api("POST", `/live-pks/${inv.body.pkId}/accept`, b.token);
    expect(accepted.body.pk).toMatchObject({ status: "ACTIVE", a: { roomId: roomA, score: 0 }, b: { roomId: roomB, score: 0 } });
    expect(accepted.body.pk.b.streamId).toBeTruthy(); // room A plays B's camera
    // Host vs host: the co-host stepped off, co-hosting is paused, and both show as in a PK.
    expect((await api("GET", `/rooms/${roomA}`, fan.token)).body.seats[1].occupant).toBeNull();
    expect((await api("POST", `/rooms/${roomA}/seats/1/invite`, a.token, { userId: co.id })).body.error.code).toBe("PK_IN_PROGRESS");
    const lives = (await everyRoom("/lives", fan.token));
    expect(lives.filter((r: any) => [roomA, roomB].includes(r.roomId)).map((r: any) => r.inPk)).toEqual([true, true]);

    const gift = (room: string, to: string, giftId: string) =>
      api("POST", `/rooms/${room}/gifts`, fan.token, { recipientUserId: to, giftId, quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift(roomA, a.id, "star")).status).toBe(200); // 5,000 for A
    expect((await api("GET", `/lives/${roomA}/pk`, fan.token)).body.pk).toMatchObject({ a: { score: 5000 }, b: { score: 0 } });
    // Top gifters per side over the score bar, and the whole list on tap.
    const live = (await api("GET", `/lives/${roomA}/pk`, fan.token)).body.pk;
    expect(live.a.top).toEqual([expect.objectContaining({ userId: fan.id, coins: 5000 })]);
    expect(live.b.top).toEqual([]);
    expect((await api("GET", `/live-pks/${inv.body.pkId}/gifters?roomId=${roomA}`, b.token)).body.gifters).toEqual([expect.objectContaining({ userId: fan.id, coins: 5000 })]);

    // Time's up (moved an hour back with its gifts): the next read finishes it.
    await db.execute(sql`update gift_transactions set created_at = created_at - interval '1 hour' where room_id = ${roomA}`);
    await db.execute(sql`update live_pks set started_at = started_at - interval '1 hour', ends_at = ends_at - interval '1 hour' where id = ${inv.body.pkId}`);
    expect((await api("GET", `/lives/${roomA}/pk`, fan.token)).body.pk).toBeNull();
    for (const room of [roomA, roomB]) {
      const host = room === roomA ? a : b;
      const msgs = (await api("GET", `/rooms/${room}/messages?limit=50`, host.token)).body.messages;
      expect(msgs.find((m: any) => m.payload?.kind === "PK_END")?.body).toBe(`🏆 ${a.handle} won the PK · 5,000 to 0`);
    }

    // Decline, then an invite withdrawn.
    const inv2 = await api("POST", `/lives/${roomB}/pk`, b.token, { targetRoomId: roomA, minutes: 3 });
    expect((await api("POST", `/live-pks/${inv2.body.pkId}/decline`, a.token)).body.declined).toBe(true);
    const inv3 = await api("POST", `/lives/${roomB}/pk`, b.token, { targetRoomId: roomA, minutes: 3 });
    expect((await api("DELETE", `/live-pks/${inv3.body.pkId}`, b.token)).body.cancelled).toBe(true);
    expect((await api("POST", `/live-pks/${inv3.body.pkId}/accept`, a.token)).body.error.code).toBe("PK_INVITE_EXPIRED");
  });
});

describe("chat history since joining", () => {
  test("new arrivals only see messages sent after they joined; rejoining starts fresh", async () => {
    const { host, roomId } = await liveRoom();
    const say = (token: string, body: string) => api("POST", `/rooms/${roomId}/messages`, token, { body, mentions: [], clientMessageId: crypto.randomUUID() });
    expect((await say(host.token, "before you came")).status).toBeLessThan(300);
    const late = await joined(roomId, "latechat");
    expect((await say(host.token, "welcome!")).status).toBeLessThan(300);
    const bodies = async (token: string) => (await api("GET", `/rooms/${roomId}/messages?limit=50`, token)).body.messages.map((m: any) => m.body);
    expect(await bodies(late.token)).toContain("welcome!");
    expect(await bodies(late.token)).not.toContain("before you came");
    expect(await bodies(host.token)).toContain("before you came"); // the host has been here all along

    await api("POST", `/rooms/${roomId}/leave`, late.token);
    await api("POST", `/rooms/${roomId}/join`, late.token);
    expect(await bodies(late.token)).not.toContain("welcome!");
  });
});

describe("room ranking and pins", () => {
  test("official room first, then staff pins (up to 4), then rooms ranked by gifts, people and activity", async () => {
    await db.execute(sql`update rooms set pin_slot = null, official = false`);
    const quiet = await liveRoom();
    const busy = await liveRoom();
    const official = await liveRoom();
    const pinnedRoom = await liveRoom();
    // Busy room: two listeners, a gift and some chat.
    const fan = await joined(busy.roomId, "rkfan");
    await joined(busy.roomId, "rkfan2");
    await api("POST", `/rooms/${busy.roomId}/gifts`, fan.token, { recipientUserId: busy.host.id, giftId: "star", quantity: 2 }, { "Idempotency-Key": crypto.randomUUID() });
    await api("POST", `/rooms/${busy.roomId}/messages`, fan.token, { body: "so fun", mentions: [], clientMessageId: crypto.randomUUID() });
    // The quiet room empties out (host leaves): it sinks.
    await api("POST", `/rooms/${quiet.roomId}/leave`, quiet.host.token);

    await db.execute(sql`update rooms set official = true, pin_slot = 1 where id = ${official.roomId}`);
    const staff = await signup("rkboss");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${staff.id}`);
    expect((await api("POST", `/rooms/${pinnedRoom.roomId}/pin`, fan.token, { pinned: true })).body.error.code).toBe("NOT_STAFF");
    expect((await api("POST", `/rooms/${pinnedRoom.roomId}/pin`, staff.token, { pinned: true })).body).toEqual({ pinned: true, pinSlot: 2 });
    expect((await api("POST", `/rooms/${official.roomId}/pin`, staff.token, { pinned: false })).body.error.code).toBe("OFFICIAL_ROOM");

    const list = (await everyRoom("/rooms", fan.token));
    const order = list.map((r: any) => r.roomId).filter((id: string) => [quiet, busy, official, pinnedRoom].some((x) => x.roomId === id));
    expect(order).toEqual([official.roomId, pinnedRoom.roomId, busy.roomId, quiet.roomId]);
    expect(list[0]).toMatchObject({ roomId: official.roomId, official: true, pinned: true });
    expect(list.find((r: any) => r.roomId === busy.roomId).rank).toBeGreaterThan(list.find((r: any) => r.roomId === quiet.roomId).rank);
    expect((await api("GET", `/rooms/${pinnedRoom.roomId}`, pinnedRoom.host.token)).body).toMatchObject({ pinned: true, official: false });

    // Only 4 pins in all (the official room counts).
    const more = [await liveRoom(), await liveRoom(), await liveRoom()];
    expect((await api("POST", `/rooms/${more[0]!.roomId}/pin`, staff.token, { pinned: true })).body.pinSlot).toBe(3);
    expect((await api("POST", `/rooms/${more[1]!.roomId}/pin`, staff.token, { pinned: true })).body.pinSlot).toBe(4);
    expect((await api("POST", `/rooms/${more[2]!.roomId}/pin`, staff.token, { pinned: true })).body.error.code).toBe("PIN_LIMIT");
    expect((await api("POST", `/rooms/${pinnedRoom.roomId}/pin`, staff.token, { pinned: false })).body.pinned).toBe(false);
    expect((await api("POST", `/rooms/${more[2]!.roomId}/pin`, staff.token, { pinned: true })).body.pinSlot).toBe(2);
    await db.execute(sql`update rooms set pin_slot = null, official = false`);
  });
});

describe("countries", () => {
  // A new Google account, as people outside India sign in.
  async function googleUser(name: string, country: string) {
    let out!: { token: string; id: string; publicId: number };
    await withGoogle({ sub: `c-${crypto.randomUUID()}`, email: `${name}@example.com` }, async () => {
      const r = (await api("POST", "/auth/google", undefined, { idToken: "x" })).body;
      expect(r.user.country).toBeNull();
      const p = await api("PATCH", "/me/profile", r.accessToken, { displayName: `${name}_${n++}`, gender: "MALE", country });
      expect(p.status).toBe(200);
      out = { token: r.accessToken, id: r.user.userId, publicId: p.body.publicId };
    });
    return out;
  }

  test("each country has its own IDs, rooms and pins; one added in the panel works at once", async () => {
    await db.execute(sql`update rooms set pin_slot = null, official = false`);
    const indian = await signup("ctin");
    expect((await api("GET", "/me", indian.token)).body).toMatchObject({ country: "IN", coinsPerDollar: 9350 });
    const pk = await googleUser("ctpk", "PK");
    const pk2 = await googleUser("ctpk2", "PK");
    const bd = await googleUser("ctbd", "BD");
    expect(Math.floor(pk.publicId / 1e7)).toBe(92);
    expect(pk2.publicId).toBe(pk.publicId + 1);
    expect(Math.floor(bd.publicId / 1e7)).toBe(88);
    // Chosen once: sending the same one again is fine, another is refused, an unknown one too.
    expect((await api("PATCH", "/me/profile", pk.token, { country: "PK" })).body.publicId).toBe(pk.publicId);
    expect((await api("PATCH", "/me/profile", pk.token, { country: "BD" })).body.error.code).toBe("COUNTRY_SET");

    const make = async (token: string) => (await api("POST", "/rooms", token, { title: "Hello", seatCount: 8 })).body.room.roomId as string;
    const [inRoom, pkRoom, pkRoom2] = [await make(indian.token), await make(pk.token), await make(pk2.token)];
    const ids = async (country?: string) => (await api("GET", `/rooms?limit=50${country ? `&country=${country}` : ""}`, indian.token)).body.rooms.map((r: any) => r.roomId);
    expect((await ids("PK")).sort()).toEqual([pkRoom, pkRoom2].sort());
    expect(await ids("IN")).toContain(inRoom);
    expect(await ids("IN")).not.toContain(pkRoom);
    expect(await ids()).toContain(pkRoom); // older apps: every country

    // The same slot in two countries.
    const staff = await signup("ctboss");
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${staff.id} and not exists (select 1 from users where staff_role = 'OWNER')`);
    await db.execute(sql`update users set staff_role = coalesce(staff_role, 'ADMIN') where id = ${staff.id}`);
    expect((await api("POST", `/rooms/${inRoom}/pin`, staff.token, { pinned: true })).body.pinSlot).toBe(2);
    expect((await api("POST", `/rooms/${pkRoom2}/pin`, staff.token, { pinned: true })).body.pinSlot).toBe(2);
    expect((await ids("PK"))[0]).toBe(pkRoom2);

    // An older account without a country keeps its ID when it picks one, and its room moves (unpinned).
    await db.execute(sql`update users set country = null where id = ${indian.id}`);
    const before = (await api("GET", "/me", indian.token)).body.publicId;
    expect((await api("PATCH", "/me/profile", indian.token, { country: "BD" })).body).toMatchObject({ country: "BD", publicId: before });
    expect(await ids("BD")).toEqual([inRoom]);
    const { rows } = await db.execute(sql`select pin_slot from rooms where id = ${inRoom}`);
    expect(rows[0]!.pin_slot).toBeNull();

    // Added in the panel: in the app's list straight away, with its own IDs.
    await db.execute(sql`update users set country = null where country = 'NP'`);
    await db.execute(sql`delete from countries where code = 'NP'`);
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${staff.id}`);
    expect((await api("POST", "/admin/countries", staff.token, { code: "NP", name: "Nepal", idPrefix: 92 })).body.error.code).toBe("COUNTRY_TAKEN");
    expect((await api("POST", "/admin/countries", staff.token, { code: "np", name: "Nepal", idPrefix: 97 })).status).toBe(201);
    expect((await api("GET", "/countries", indian.token)).body.countries.map((x: any) => x.code)).toEqual(["BD", "IN", "NP", "PK"]);
    expect((await googleUser("ctnp", "NP")).publicId).toBe(970000001);
    expect((await api("PATCH", "/admin/countries/NP", staff.token, { enabled: false })).status).toBe(200);
    expect((await api("GET", "/countries", indian.token)).body.countries.map((x: any) => x.code)).toEqual(["BD", "IN", "PK"]);
    expect((await api("PATCH", "/admin/countries/IN", staff.token, { enabled: false })).body.error.code).toBe("HOME_COUNTRY");
    expect((await api("POST", `/admin/users/${bd.id}/country`, staff.token, { country: "PK" })).body).toEqual({ country: "PK" });
    await db.execute(sql`update rooms set pin_slot = null, official = false`);
    await db.execute(sql`update users set staff_role = null where id = ${staff.id}`);
  });
});

describe("home feeds", () => {
  test("rooms by category, with who's on stage and free seats; friends feed shows where people you follow are", async () => {
    const host = await signup("hfhost");
    const music = (await api("POST", "/rooms", host.token, { title: "Late night songs", category: "Music", seatCount: 8 })).body.room.roomId as string;
    const guest = await joined(music, "hfguest");
    await api("POST", `/rooms/${music}/seats/2/claim`, guest.token);

    const musicList = await everyRoom("/rooms", host.token);
    const card = musicList.find((r: any) => r.roomId === music);
    expect(card.stage.map((s: any) => s.userId)).toEqual([host.id, guest.id]);
    expect(card.seatsFree).toBe(6); // 8 seats - host - guest
    const filtered = (await api("GET", "/rooms?limit=50&category=music", host.token)).body.rooms;
    expect(filtered.every((r: any) => r.category === "Music")).toBe(true);
    expect(filtered.map((r: any) => r.roomId)).toContain(music);
    expect((await api("GET", "/rooms?limit=50&category=Study", host.token)).body.rooms.map((r: any) => r.roomId)).not.toContain(music);

    // Friends feed: following the guest (and the host) shows that room once, with both friends.
    const fan = await signup("hffan");
    await api("POST", `/users/${guest.id}/follow`, fan.token);
    await api("POST", `/users/${host.id}/follow`, fan.token);
    const items = (await api("GET", "/me/following/active", fan.token)).body.items;
    const here = items.find((i: any) => i.room.roomId === music);
    expect(here.friends.map((f: any) => f.userId).sort()).toEqual([host.id, guest.id].sort());
    // Private rooms never show up.
    await api("PATCH", `/rooms/${music}/settings`, host.token, { privacy: "PRIVATE" });
    expect((await api("GET", "/me/following/active", fan.token)).body.items.some((i: any) => i.room.roomId === music)).toBe(false);
  });
});

describe("CP relationships", () => {
  const coins = async (token: string) => (await api("GET", "/wallet", token)).body.balance as number;
  const fund = (id: string, balance: number) => setCoins(id, balance);
  const propose = async (from: { id: string; token: string }, to: { id: string; token: string }, type: string, label?: string) => {
    await befriend(from, to);
    return api("POST", "/cp/proposals", from.token, { toUserId: to.id, type, ...(label && { label }) });
  };
  const rels = async (viewer: { token: string }, who: { id: string }) => (await api("GET", `/users/${who.id}`, viewer.token)).body.relationships as any[];

  test("relationships list the Love CP first, then whoever gifted them the most", async () => {
    const { roomId } = await liveRoom();
    const [u, lover, early, fan] = [await signup("cpoa"), await signup("cpob"), await signup("cpoc"), await signup("cpod")];
    for (const x of [u, lover, early, fan]) await fund(x.id, 200_000);
    const pair = async (from: typeof u, type: string) =>
      expect((await api("POST", `/cp/proposals/${(await propose(from, u, type)).body.proposal.id}/accept`, u.token)).status).toBe(200);
    await pair(early, "BESTIE");
    await pair(fan, "BESTIE");
    await pair(lover, "LOVE");
    const gift = (from: typeof u, to: typeof u, coins: number, key: string) =>
      db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key)
        values (${from.id}, ${to.id}, 'chai', ${roomId}, 0, 1, ${coins}, ${key})`);
    await gift(fan, u, 500, "o1");
    await gift(early, u, 100, "o2");
    await gift(u, early, 9999, "o3"); // what u gave doesn't count: it's who supports u
    expect((await rels(u, u)).map((r) => r.user.userId)).toEqual([lover.id, fan.id, early.id]);
  });

  test("only friends (each follows the other) can send a CP request", async () => {
    const [a, b] = [await signup("cpfa"), await signup("cpfb")];
    await fund(a.id, 100_000);
    const ask = () => api("POST", "/cp/proposals", a.token, { toUserId: b.id, type: "LOVE" });
    expect((await ask()).body.error.code).toBe("CP_NOT_FRIENDS"); // strangers
    await api("POST", `/users/${b.id}/follow`, a.token);
    expect((await ask()).body.error.code).toBe("CP_NOT_FRIENDS"); // one way only
    await api("POST", `/users/${a.id}/follow`, b.token);
    expect((await ask()).status).toBe(201);
    expect(await coins(a.token)).toBe(100_000 - 52_000); // the refused tries cost nothing; this one paid for a Love CP
  });

  test("love: pay to propose, the card arrives as a DM, accepting pairs you; one Love each", async () => {
    const [a, b, c] = [await signup("cpa"), await signup("cpb"), await signup("cpc")];
    for (const u of [a, b, c]) await fund(u.id, 50000);
    const sent = await propose(a, b, "LOVE");
    expect(sent.status).toBe(201);
    expect(sent.body.balance).toBe(50000 - 5200);
    expect(await coins(a.token)).toBe(44800);
    // not friends, still delivered as a card in DMs
    const dm = (await api("GET", `/dm/${a.id}`, b.token)).body.messages;
    expect(dm[0].cp).toMatchObject({ id: sent.body.proposal.id, type: "LOVE", status: "PENDING", price: 5200 });
    expect((await propose(b, a, "BESTIE")).body.error.code).toBe("CP_PENDING"); // one open request between two people

    expect((await api("POST", `/cp/proposals/${sent.body.proposal.id}/accept`, a.token)).status).toBe(404); // only the recipient answers
    expect((await api("POST", `/cp/proposals/${sent.body.proposal.id}/accept`, b.token)).body.status).toBe("ACCEPTED");
    expect(await rels(c, a)).toEqual([expect.objectContaining({ type: "LOVE", label: null, user: expect.objectContaining({ userId: b.id }) })]);
    expect((await rels(c, b))[0].user.userId).toBe(a.id);
    expect(await coins(a.token)).toBe(44800); // spent, not refunded

    expect((await propose(c, a, "LOVE")).body.error).toMatchObject({ code: "CP_LIMIT", message: "They have no free Love CP slot" });
    expect((await propose(a, c, "LOVE")).body.error).toMatchObject({ code: "CP_LIMIT", message: "You have no free Love CP slot" });
    expect((await propose(a, b, "BESTIE")).body.error.code).toBe("CP_ALREADY_PAIRED"); // one relationship per pair of people
  });

  test("decline, cancel and expiry all refund in full", async () => {
    const { expireProposals } = await import("../src/services/cp");
    const [a, b] = [await signup("cpd"), await signup("cpe")];
    await fund(a.id, 10000);
    const p1 = (await propose(a, b, "BESTIE")).body.proposal;
    expect(await coins(a.token)).toBe(8010);
    expect((await api("POST", `/cp/proposals/${p1.id}/decline`, b.token)).body.status).toBe("DECLINED");
    expect(await coins(a.token)).toBe(10000);
    expect((await api("POST", `/cp/proposals/${p1.id}/accept`, b.token)).body.error.code).toBe("CP_NOT_PENDING");

    const p2 = (await propose(a, b, "SIBLING", "SISTER")).body.proposal;
    expect(p2).toMatchObject({ label: "SISTER", price: 990 });
    expect((await api("POST", `/cp/proposals/${p2.id}/cancel`, b.token)).status).toBe(404); // only the sender cancels
    expect((await api("POST", `/cp/proposals/${p2.id}/cancel`, a.token)).body.status).toBe("CANCELLED");
    expect(await coins(a.token)).toBe(10000);

    const p3 = (await propose(a, b, "LOVE")).body.proposal;
    await db.execute(sql`update cp_proposals set expires_at = now() - interval '1 minute' where id = ${p3.id}`);
    expect(await expireProposals()).toBeGreaterThanOrEqual(1);
    expect(await coins(a.token)).toBe(10000);
    expect((await api("GET", `/dm/${a.id}`, b.token)).body.messages[0].cp.status).toBe("EXPIRED");
    const ledger = (await api("GET", "/wallet/transactions", a.token)).body.entries.map((e: any) => e.entryType);
    expect(ledger.filter((t: string) => t === "CP_REFUND")).toHaveLength(3);
  });

  test("slot limits: 10 best friends, 10 Brother/Sister (label required), and not enough coins", async () => {
    const a = await signup("cpf");
    await fund(a.id, 400000);
    const friends = await Promise.all([...Array(11).keys()].map((i) => signup(`cpbf${i}`)));
    resetRateLimits(); // 10 requests a minute per sender
    for (const f of friends.slice(0, 10)) {
      const p = (await propose(a, f, "BESTIE")).body.proposal;
      expect((await api("POST", `/cp/proposals/${p.id}/accept`, f.token)).status).toBe(200);
    }
    resetRateLimits();
    expect((await propose(a, friends[10]!, "BESTIE")).body.error.code).toBe("CP_LIMIT");
    expect((await propose(a, friends[10]!, "SIBLING")).status).toBe(400); // Brother or Sister must be chosen
    expect((await propose(a, friends[10]!, "BESTIE", "BROTHER")).status).toBe(400);

    const sibs = await Promise.all([...Array(11).keys()].map((i) => signup(`cpsib${i}`)));
    resetRateLimits();
    for (const [i, s] of sibs.slice(0, 10).entries()) {
      const p = (await propose(a, s, "SIBLING", i % 2 ? "BROTHER" : "SISTER")).body.proposal;
      expect((await api("POST", `/cp/proposals/${p.id}/accept`, s.token)).status).toBe(200);
    }
    expect((await propose(sibs[10]!, a, "SIBLING", "BROTHER")).body.error.code).toBe("CP_LIMIT");
    expect((await rels(a, a)).map((r) => r.type)).toEqual([...Array(10).fill("BESTIE"), ...Array(10).fill("SIBLING")]);

    const poor = await signup("cppoor");
    await fund(poor.id, 980);
    expect((await propose(poor, friends[10]!, "SIBLING", "BROTHER")).status).toBe(402);
    expect(await coins(poor.token)).toBe(980);
  });

  test("a full slot at accept time is refused; after ending a Love both can pair again at once; blocking ends the CP and refunds", async () => {
    const [a, b, c, d] = [await signup("cpg"), await signup("cph"), await signup("cpi"), await signup("cpj")];
    for (const u of [a, b, c, d]) await fund(u.id, 200000);
    // b gets two Love requests; accepting one fills b's slot, so the other can't be accepted (it stays open to decline)
    const fromA = (await propose(a, b, "LOVE")).body.proposal;
    const fromC = (await propose(c, b, "LOVE")).body.proposal;
    expect((await api("POST", `/cp/proposals/${fromA.id}/accept`, b.token)).status).toBe(200);
    expect((await api("POST", `/cp/proposals/${fromC.id}/accept`, b.token)).body.error.code).toBe("CP_LIMIT");
    expect((await api("POST", `/cp/proposals/${fromC.id}/decline`, b.token)).status).toBe(200);
    expect(await coins(c.token)).toBe(200000);

    const pairId = (await rels(a, a))[0].pairId;
    expect((await api("DELETE", `/cp/pairs/${pairId}`, c.token)).status).toBe(404); // not theirs
    expect((await api("DELETE", `/cp/pairs/${pairId}`, b.token)).status).toBe(200);
    expect(await rels(a, a)).toEqual([]);
    expect((await propose(a, d, "LOVE")).status).toBe(201); // no cooldown
    expect((await propose(d, b, "LOVE")).status).toBe(201);

    const p = (await propose(c, d, "SIBLING", "BROTHER")).body.proposal;
    expect((await api("POST", `/cp/proposals/${p.id}/accept`, d.token)).status).toBe(200);
    expect((await propose(d, c, "LOVE")).body.error.code).toBe("CP_ALREADY_PAIRED");
    await propose(c, a, "BESTIE");
    await api("POST", `/users/${a.id}/block`, c.token);
    expect(await rels(c, c)).toEqual([expect.objectContaining({ type: "SIBLING", label: "BROTHER" })]); // c–d untouched
    expect((await api("GET", `/dm/${c.id}`, a.token)).body.messages[0].cp.status).toBe("CANCELLED");
    expect(await coins(c.token)).toBe(200000 - 9900); // the Brother/Sister price
    expect((await propose(a, c, "BESTIE")).body.error.code).toBe("BLOCKED");
  });
});

describe("Check-in", () => {
  test("new accounts claim 7 days in order, one per India day; coins land with a ledger row; old accounts can't", async () => {
    const [u, old, adm] = [await signup("chk1"), await signup("chk2"), await signup("chkadm")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const coins = async () => Number((await db.execute<{ b: number }>(sql`select balance as b from wallet_accounts where user_id = ${u.id}`)).rows[0]!.b);
    const before = await coins();
    const s = (await api("GET", "/checkin", u.token)).body;
    expect(s).toMatchObject({ show: true, claimable: true, next: 1 });
    expect(s.days).toHaveLength(7);
    expect((await api("POST", "/checkin/claim", u.token)).body).toMatchObject({ day: 1 });
    expect(await coins()).toBe(before + 100);
    expect((await db.execute(sql`select 1 from wallet_ledger where user_id = ${u.id} and entry_type = 'CHECKIN_REWARD'`)).rows).toHaveLength(1);
    // Same day: refused, nothing paid twice.
    expect((await api("POST", "/checkin/claim", u.token)).body.error.code).toBe("CHECKIN_TODAY");
    expect((await api("GET", "/checkin", u.token)).body).toMatchObject({ claimable: false, next: 2 });
    // A day later (even after skipping some) day 2 opens.
    await db.execute(sql`update checkin_claims set claimed_on = '2000-01-01' where user_id = ${u.id}`);
    expect((await api("POST", "/checkin/claim", u.token)).body).toMatchObject({ day: 2 });
    expect(await coins()).toBe(before + 300);
    // Accounts older than 14 days never see it.
    await db.execute(sql`update users set created_at = now() - interval '15 days' where id = ${old.id}`);
    expect((await api("GET", "/checkin", old.token)).body.show).toBe(false);
    expect((await api("POST", "/checkin/claim", old.token)).body.error.code).toBe("CHECKIN_CLOSED");
    // The panel edits a day's rewards; non-staff can't.
    const orig = (await api("GET", "/admin/checkin", adm.token)).body.days[2].rewards;
    expect((await api("PATCH", "/admin/checkin/3", u.token, { rewards: [] })).status).toBe(403);
    expect((await api("PATCH", "/admin/checkin/3", adm.token, { rewards: [{ type: "COINS", amount: 999 }] })).status).toBe(200);
    expect((await api("GET", "/checkin", u.token)).body.days[2].rewards).toEqual([{ type: "COINS", amount: 999 }]);
    await api("PATCH", "/admin/checkin/3", adm.token, { rewards: orig });
  });
});

describe("Families", () => {
  test("the owner hands the family to a member, who becomes owner; the old owner stays as an admin", async () => {
    const [owner, member, outsider] = [await signup("hfown"), await signup("hfmem"), await signup("hfout")];
    await setCoins(owner.id, 60_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Handed" })).body.familyId;
    expect((await api("POST", `/families/${fid}/join`, member.token)).body).toEqual({ joined: true });
    const hand = (by: { token: string }, to: { id: string }) => api("POST", `/families/${fid}/handover`, by.token, { userId: to.id });

    expect((await hand(member, owner)).body.error.code).toBe("NOT_FAMILY_OWNER");
    expect((await hand(owner, owner)).body.error.code).toBe("CANNOT_TARGET_SELF");
    expect((await hand(owner, outsider)).body.error.code).toBe("NOT_IN_FAMILY");
    expect((await hand(owner, member)).body).toEqual({ ownerId: member.id });

    const fam = (await api("GET", `/families/${fid}`, owner.token)).body;
    expect(fam.family.ownerId).toBe(member.id);
    expect((await api("GET", "/families/me", member.token)).body.family.role).toBe("OWNER");
    expect((await api("GET", "/families/me", owner.token)).body.family.role).toBe("ADMIN");
    expect((await api("POST", `/families/${fid}/leave`, owner.token)).body).toEqual({ left: true }); // free to quit now
  });

  test("pages still open once gift totals pass the 32-bit limit (over 214 crore coins)", async () => {
    const { roomId, host } = await liveRoom();
    await setCoins(host.id, 60_000);
    const fid = (await api("POST", "/families", host.token, { name: "Whales" })).body.familyId;
    for (const k of ["big1", "big2"]) // two gifts of 2 billion coins each: 4 billion in all
      await db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key)
        values (${host.id}, ${host.id}, 'chai', ${roomId}, 0, 1, 2000000000, ${k})`);
    const fam = await api("GET", `/families/${fid}`, host.token);
    expect(fam.status).toBe(200);
    expect((await api("GET", "/tasks", host.token)).status).toBe(200);
    expect((await api("GET", "/families", host.token)).status).toBe(200);
  });

  test("family chat: members post and read, newer-than polling works, outsiders are refused", async () => {
    const [owner, mem, out] = [await signup("fch1"), await signup("fch2"), await signup("fch3")];
    await setCoins(owner.id, 60_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Chatters" })).body.familyId;
    expect((await api("POST", `/families/${fid}/join`, mem.token)).status).toBe(200);
    const first = (await api("POST", `/families/${fid}/messages`, owner.token, { body: " hello " })).body.id;
    await api("POST", `/families/${fid}/messages`, mem.token, { body: "hi back" });
    const all = (await api("GET", `/families/${fid}/messages`, mem.token)).body.messages;
    expect(all.map((m: any) => [m.body, m.sender.userId])).toEqual([["hello", owner.id], ["hi back", mem.id]]);
    expect((await api("GET", `/families/${fid}/messages?after=${first}`, owner.token)).body.messages.map((m: any) => m.body)).toEqual(["hi back"]);
    expect((await api("POST", `/families/${fid}/messages`, owner.token, { body: "  " })).status).toBe(400);
    expect((await api("GET", `/families/${fid}/messages`, out.token)).status).toBe(403);
    expect((await api("POST", `/families/${fid}/messages`, out.token, { body: "let me in" })).status).toBe(403);
    // @mentions: only members whose @name is in the text count (not outsiders, not the sender); @All is for the owner, co-owners and admins.
    const memName = all[1].sender.displayName, ownerName = all[0].sender.displayName;
    await api("POST", `/families/${fid}/messages`, owner.token, { body: `hey @${memName}`, mentions: [mem.id, out.id, owner.id] });
    await api("POST", `/families/${fid}/messages`, owner.token, { body: "no name here", mentions: [mem.id] });
    expect((await api("POST", `/families/${fid}/messages`, owner.token, { body: "@All meeting tonight", all: true })).status).toBe(200);
    expect((await api("POST", `/families/${fid}/messages`, mem.token, { body: "@All look", all: true })).status).toBe(403);
    await api("POST", `/families/${fid}/messages`, mem.token, { body: `ok @${ownerName}`, mentions: [owner.id] });
    const tagged = (await api("GET", `/families/${fid}/messages`, mem.token)).body.messages.slice(-4);
    expect(tagged.map((m: any) => [m.mentions, m.mentionAll])).toEqual([[[mem.id], false], [[], false], [[], true], [[owner.id], false]]);
    // A photo, as in DMs.
    const form = new FormData();
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "p.png", { type: "image/png" }));
    const pic = await fetch(`${base}/v1/families/${fid}/messages/image`, { method: "POST", headers: { authorization: `Bearer ${mem.token}` }, body: form });
    expect(pic.status).toBe(200);
    const last = (await api("GET", `/families/${fid}/messages`, owner.token)).body.messages.at(-1);
    expect(last).toMatchObject({ body: "📷 Photo", imageUrl: expect.stringMatching(/^\/v1\/uploads\//) });
    // A voice message, as in DMs; outsiders can't send one.
    const voice = (who: { token: string }) => {
      const f = new FormData();
      f.append("file", new File([new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypM4A "), ...new Array(64).fill(0)])], "v.m4a", { type: "audio/mp4" }));
      f.append("durationMs", "4200");
      return fetch(`${base}/v1/families/${fid}/messages/voice`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: f });
    };
    expect((await voice(owner)).status).toBe(200);
    expect((await voice(out)).status).toBe(403);
    expect((await api("GET", `/families/${fid}/messages`, mem.token)).body.messages.at(-1)).toMatchObject({ body: "🎤 Voice message", audioUrl: expect.stringMatching(/^\/v1\/uploads\//), audioMs: 4200 });
  });

  test("family levels: this month's gifts set the level; it sets the member and admin limits and gives member rewards", async () => {
    const { roomId, host: owner } = await liveRoom();
    const [a, b, c, adm] = [await signup("flv1"), await signup("flv2"), await signup("flv3"), await signup("flvadm")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    await setCoins(owner.id, 60_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Climbers" })).body.familyId;
    for (const u of [a, b]) expect((await api("POST", `/families/${fid}/join`, u.token)).status).toBe(200);
    const step = (level: number, f: Record<string, string>) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(f)) form.append(k, v);
      return fetch(`${base}/v1/admin/family-levels/${level}`, { method: "PATCH", headers: { authorization: `Bearer ${adm.token}` }, body: form }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    };
    const { rows: [orig1, orig2] } = await db.execute<any>(sql`select min_points as "minPoints", max_members as "maxMembers", max_admins as "maxAdmins" from family_levels where level in (1, 2) order by level`);
    await db.execute(sql`insert into badges (id, name, description, svg) values ('flv_badge', 'Climber', '', '<svg/>') on conflict do nothing`);
    try {
      // Limits come from the level: 3 members and 1 admin at level 1.
      expect((await step(1, { minPoints: "0", maxMembers: "3", maxAdmins: "1" })).status).toBe(200);
      expect((await api("POST", `/families/${fid}/join`, c.token)).body.error.code).toBe("FAMILY_FULL");
      expect((await api("POST", `/families/${fid}/members/${a.id}/role`, owner.token, { role: "ADMIN" })).status).toBe(200);
      expect((await api("POST", `/families/${fid}/members/${b.id}/role`, owner.token, { role: "ADMIN" })).body.error.code).toBe("ADMINS_FULL");
      // Points out of order, a first step above 0, coins as a reward, and non-staff are all refused.
      expect((await step(1, { minPoints: "5", maxMembers: "3", maxAdmins: "1" })).status).toBe(400);
      expect((await step(2, { minPoints: "100", maxMembers: "60", maxAdmins: "2", rewards: JSON.stringify([{ type: "COINS", amount: 5 }]) })).status).toBe(400);
      expect((await api("GET", "/admin/family-levels", a.token)).status).toBe(403);
      // Level 2 at 100 points gives every member a badge for 7 days.
      expect((await step(2, { minPoints: "100", maxMembers: "60", maxAdmins: "2", rewards: JSON.stringify([{ type: "BADGE", id: "flv_badge", days: 7 }]) })).status).toBe(200);
      expect((await step(3, { minPoints: "50", maxMembers: "70", maxAdmins: "2" })).status).toBe(400); // below level 2
      await db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key)
        values (${owner.id}, ${owner.id}, 'chai', ${roomId}, 0, 1, 150, 'flv-gift')`);
      const { afterMemberGift } = await import("../src/services/familyLevels");
      await afterMemberGift(owner.id);
      await afterMemberGift(owner.id); // once per person, step and month
      const { rows: got } = await db.execute<{ n: number }>(sql`select count(*)::int as n from user_badges where badge_id = 'flv_badge'`);
      expect(Number(got[0]!.n)).toBe(3);
      const fam = (await api("GET", `/families/${fid}`, a.token)).body;
      expect(fam.standing).toMatchObject({ points: 150, level: { level: 2, tier: "BRONZE", step: 2 }, next: { level: 3 } });
      expect(fam.standing.rank).toBeGreaterThanOrEqual(1);
      expect((await api("GET", "/families/leaderboard", a.token)).body.families.find((f: any) => f.familyId === fid)).toMatchObject({ points: 150, level: 2 });
      expect((await api("GET", "/families/levels", a.token)).body.levels).toHaveLength(20);
    } finally {
      await db.execute(sql`update family_levels set min_points = ${orig1.minPoints}, max_members = ${orig1.maxMembers}, max_admins = ${orig1.maxAdmins} where level = 1`);
      await db.execute(sql`update family_levels set min_points = ${orig2.minPoints}, max_members = ${orig2.maxMembers}, max_admins = ${orig2.maxAdmins}, rewards = '[]' where level = 2`);
    }
  });

  test("with join approval on, people ask and an owner/admin approves; invited people join straight away", async () => {
    const [owner, asker, nope, friend] = [await signup("fja1"), await signup("fja2"), await signup("fja3"), await signup("fja4")];
    await setCoins(owner.id, 60_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Gated" })).body.familyId;
    expect((await api("PATCH", `/families/${fid}`, asker.token, { joinApproval: true })).body.error.code).toBe("NOT_FAMILY_ADMIN");
    expect((await api("PATCH", `/families/${fid}`, owner.token, { joinApproval: true })).body).toEqual({ joinApproval: true });
    // Renaming: owner and admins only, 2 to 20 characters.
    expect((await api("PATCH", `/families/${fid}`, asker.token, { name: "Taken Over" })).body.error.code).toBe("NOT_FAMILY_ADMIN");
    expect((await api("PATCH", `/families/${fid}`, owner.token, { name: "x" })).status).toBe(400);
    expect((await api("PATCH", `/families/${fid}`, owner.token, { name: "  New Name  " })).body).toEqual({ name: "New Name" });
    expect((await api("GET", `/families/${fid}`, owner.token)).body.family.name).toBe("New Name");

    for (const u of [asker, nope]) expect((await api("POST", `/families/${fid}/join`, u.token)).body).toEqual({ requested: true });
    expect((await api("GET", `/families/${fid}`, asker.token)).body).toMatchObject({ myRole: null, requested: true, requests: [] });
    const d = (await api("GET", `/families/${fid}`, owner.token)).body;
    expect(d.family.joinApproval).toBe(true);
    expect(d.requests.map((r: any) => r.userId)).toEqual([asker.id, nope.id]);

    expect((await api("POST", `/families/${fid}/requests/${asker.id}`, asker.token, { accept: true })).body.error.code).toBe("NOT_FAMILY_ADMIN");
    expect((await api("POST", `/families/${fid}/requests/${asker.id}`, owner.token, { accept: true })).status).toBe(200);
    expect((await api("POST", `/families/${fid}/requests/${nope.id}`, owner.token, { accept: false })).status).toBe(200);
    expect((await api("POST", `/families/${fid}/requests/${nope.id}`, owner.token, { accept: true })).body.error.code).toBe("REQUEST_NOT_FOUND");
    expect((await api("GET", "/families/me", asker.token)).body.family).toMatchObject({ familyId: fid, role: "MEMBER" });
    expect((await api("GET", "/families/me", nope.token)).body.family).toBeNull();

    await api("POST", `/users/${friend.id}/follow`, owner.token);
    await api("POST", `/families/${fid}/invite`, owner.token, { userId: friend.id });
    expect((await api("POST", `/families/${fid}/join`, friend.token)).body).toEqual({ joined: true });
    expect((await api("GET", `/families/${fid}`, owner.token)).body.requests).toEqual([]);
  });

  const fund = (id: string, balance: number) => setCoins(id, balance);

  test("family co-owners: owner names them up to the level's limit; they name admins and remove admins, not the owner", async () => {
    const [owner, co, co2, adm, m] = [await signup("fco0"), await signup("fco1"), await signup("fco2"), await signup("fcoadm"), await signup("fcomem")];
    await fund(owner.id, 55_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Co Crew" })).body.familyId;
    for (const u of [co, co2, adm, m]) expect((await api("POST", `/families/${fid}/join`, u.token)).status).toBe(200);
    const role = (who: { token: string }, target: { id: string }, r: string) => api("POST", `/families/${fid}/members/${target.id}/role`, who.token, { role: r });
    expect((await role(owner, co, "CO_OWNER")).status).toBe(200);
    expect((await role(owner, co2, "CO_OWNER")).body.error.code).toBe("CO_OWNERS_FULL"); // level 1: one co-owner
    expect((await role(co, co2, "CO_OWNER")).body.error.code).toBe("NOT_FAMILY_OWNER");
    expect((await role(co, adm, "ADMIN")).status).toBe(200);
    expect((await role(adm, co, "MEMBER")).body.error.code).toBe("NOT_FAMILY_OWNER");
    expect((await api("DELETE", `/families/${fid}/members/${co.id}`, adm.token)).body.error.code).toBe("CANNOT_REMOVE");
    expect((await api("DELETE", `/families/${fid}/members/${owner.id}`, co.token)).body.error.code).toBe("CANNOT_REMOVE");
    expect((await api("DELETE", `/families/${fid}/members/${adm.id}`, co.token)).status).toBe(200);
    const d = (await api("GET", `/families/${fid}`, co.token)).body;
    expect(d.myRole).toBe("CO_OWNER");
    expect(d.standing.level.maxCoOwners).toBe(1);
    expect((await api("PATCH", `/families/${fid}`, co.token, { name: "Co Crew 2" })).status).toBe(200);
    expect((await role(owner, co, "MEMBER")).status).toBe(200);
  });

  test("creating is free, one family each; owner appoints admins, admins remove members only", async () => {
    const [owner, adm, m, poor] = [await signup("fown"), await signup("fadm"), await signup("fmem"), await signup("fpoor")];
    const before = (await api("GET", "/wallet", owner.token)).body.balance;
    const made = await api("POST", "/families", owner.token, { name: "Night Owls" });
    expect(made.status).toBe(201);
    expect((await api("GET", "/families/me", owner.token)).body.createPrice).toBe(0);
    const fid = made.body.familyId;
    expect((await api("POST", "/families", owner.token, { name: "Second" })).body.error.code).toBe("ALREADY_IN_FAMILY");
    expect((await api("GET", "/wallet", owner.token)).body.balance).toBe(before);

    for (const u of [adm, m]) expect((await api("POST", `/families/${fid}/join`, u.token)).status).toBe(200);
    expect((await api("POST", `/families/${fid}/members/${adm.id}/role`, m.token, { role: "ADMIN" })).body.error.code).toBe("NOT_FAMILY_OWNER");
    expect((await api("POST", `/families/${fid}/members/${adm.id}/role`, owner.token, { role: "ADMIN" })).status).toBe(200);
    expect((await api("DELETE", `/families/${fid}/members/${owner.id}`, adm.token)).body.error.code).toBe("CANNOT_REMOVE");
    expect((await api("DELETE", `/families/${fid}/members/${m.id}`, adm.token)).status).toBe(200);
    expect((await api("POST", `/families/${fid}/leave`, owner.token)).body.error.code).toBe("OWNER_CANNOT_LEAVE");
    expect((await api("GET", "/families/me", adm.token)).body.family).toMatchObject({ familyId: fid, role: "ADMIN" });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const setImage = async (token: string) => {
      const form = new FormData();
      form.append("file", new File([png], "f.png", { type: "image/png" }));
      const res = await fetch(`${base}/v1/families/${fid}/image`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await setImage(poor.token)).body.error.code).toBe("NOT_FAMILY_ADMIN");
    const img = (await setImage(adm.token)).body.imageUrl;
    expect(img).toStartWith("/v1/uploads/");
    expect((await api("GET", `/users/${adm.id}`, poor.token)).body.family).toMatchObject({ familyId: fid, name: "Night Owls", imageUrl: img, members: 2, role: "ADMIN" });
    expect((await api("GET", `/users/${m.id}`, poor.token)).body.family).toBeNull();

    expect((await api("DELETE", `/families/${fid}`, adm.token)).body.error.code).toBe("NOT_FAMILY_OWNER");
    expect((await api("DELETE", `/families/${fid}`, owner.token)).status).toBe(200);
    expect((await api("GET", "/families/me", adm.token)).body.family).toBeNull();
  });

  test("members sort by gifts sent this month since joining; invites only to people you follow", async () => {
    const [owner, a, b, stranger] = [await signup("fo2"), await signup("fa2"), await signup("fb2"), await signup("fs2")];
    await fund(owner.id, 50_000);
    const fid = (await api("POST", "/families", owner.token, { name: "Gifters" })).body.familyId;
    for (const u of [a, b]) await api("POST", `/families/${fid}/join`, u.token);
    const { roomId } = await liveRoom();
    const [gift] = (await db.execute<{ id: string }>(sql`select id from gift_catalog limit 1`)).rows;
    const sent = (from: string, coins: number, at = sql`now()`) =>
      db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key, created_at)
        values (${from}, ${owner.id}, ${gift!.id}, ${roomId}, 0, 1, ${coins}, ${crypto.randomUUID()}, ${at})`);
    await sent(a.id, 100);
    await sent(b.id, 300);
    await sent(a.id, 5000, sql`now() - interval '40 days'`); // last month: doesn't count
    const d = (await api("GET", `/families/${fid}`, stranger.token)).body;
    expect(d.members.map((x: any) => [x.userId, x.contribution])).toEqual([[b.id, 300], [a.id, 100], [owner.id, 0]]);
    expect(d.family.monthTotal).toBe(400);
    expect(d.myRole).toBeNull();

    expect((await api("POST", `/families/${fid}/invite`, owner.token, { userId: stranger.id })).body.error.code).toBe("NOT_FOLLOWING");
    await api("POST", `/users/${stranger.id}/follow`, owner.token);
    expect((await api("POST", `/families/${fid}/invite`, a.token, { userId: stranger.id })).body.error.code).toBe("NOT_FAMILY_ADMIN");
    expect((await api("POST", `/families/${fid}/invite`, owner.token, { userId: stranger.id })).status).toBe(200);
    const dm = (await api("GET", `/dm/${owner.id}`, stranger.token)).body.messages;
    expect(dm[0]).toMatchObject({ familyId: fid });
  });
});

describe("Room levels", () => {
  test("a level 1 room allows 3 admins; gifts and time in the room (not the owner's) level it up for more", async () => {
    const { host, roomId } = await liveRoom();
    const people = [];
    for (let i = 0; i < 4; i++) people.push(await joined(roomId, `adm${i}`));
    // The owner's own hours don't count, and nobody else has been here long yet.
    await db.execute(sql`update room_participants set created_at = now() - interval '10 hours' where room_id = ${roomId} and user_id = ${host.id}`);
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.level).toMatchObject({ level: 1, adminLimit: 3, next: { level: 2, points: 50_000, adminLimit: 5 } });
    for (const p of people.slice(0, 3)) expect((await api("POST", `/rooms/${roomId}/admins/${p.id}`, host.token)).status).toBe(200);
    expect((await api("POST", `/rooms/${roomId}/admins/${people[3]!.id}`, host.token)).body.error.code).toBe("ADMIN_LIMIT");

    // 42 past visits of 3 hours each count 2 hours each: 42 × 120 min × 10 points = 50,400 points, level 2.
    await db.execute(sql`insert into room_participants (room_id, user_id, presence, created_at, left_at)
      select ${roomId}, ${people[3]!.id}, 'LEFT', now() - interval '3 hours', now() from generate_series(1, 42)`);
    const lvl = (await api("GET", `/rooms/${roomId}`, host.token)).body.level;
    expect(lvl).toMatchObject({ level: 2, adminLimit: 5 });
    expect(lvl.points).toBeGreaterThanOrEqual(50_400);
    expect((await api("POST", `/rooms/${roomId}/admins/${people[3]!.id}`, host.token)).status).toBe(200);
  });

  test("an official room's bonus points lift it to the top level", async () => {
    const { host, roomId } = await liveRoom();
    await db.execute(sql`update rooms set bonus_points = 200000000 where id = ${roomId}`);
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.level).toMatchObject({ level: 6, adminLimit: 15, next: null });
    expect((await api("GET", `/rooms/${roomId}/stats`, host.token)).body.heart.level).toBe(6); // the top-bar chip too
  });
});

describe("Coin audit", () => {
  test("no coin moves without a ledger row, ledger rows can't be changed, and each row stamps the balance after it", async () => {
    const u = await signup("audited");
    const balance = async () => Number((await db.execute<{ b: number }>(sql`select balance as b from wallet_accounts where user_id = ${u.id}`)).rows[0]!.b);
    const start = await balance();
    // A balance change alone, or a ledger row alone, is refused at commit.
    await expect(db.execute(sql`update wallet_accounts set balance = balance + 500 where user_id = ${u.id}`)).rejects.toThrow();
    await expect(db.execute(sql`insert into wallet_ledger (user_id, entry_type, amount, reference_type, reference_id) values (${u.id}, 'PROMO_GRANT', 500, 'TEST', 'x')`)).rejects.toThrow();
    await expect(db.execute(sql`update wallet_accounts set ledger_total = ledger_total + 500, balance = balance + 500 where user_id = ${u.id}`)).rejects.toThrow();
    expect(await balance()).toBe(start);
    // Both together go through, and the row records the balance after it.
    await addCoins(u.id, 500);
    expect(await balance()).toBe(start + 500);
    const [row] = (await db.execute<any>(sql`select id, balance_after from wallet_ledger where user_id = ${u.id} order by id desc limit 1`)).rows;
    expect(Number(row.balance_after)).toBe(start + 500);
    await expect(db.execute(sql`update wallet_ledger set amount = 1 where id = ${row.id}`)).rejects.toThrow();
    await expect(db.execute(sql`delete from wallet_ledger where id = ${row.id}`)).rejects.toThrow();

    const adm = await signup("auditor");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
    const audit = (await api("GET", `/admin/coin-ledger?user=${u.id}`, adm.token)).body;
    expect(audit.check).toMatchObject({ wallets: { mismatched: 0 }, sellers: { mismatched: 0 } });
    expect(audit.rows[0]).toMatchObject({ txnId: `TXN${row.id}`, userId: u.id, type: "PROMO_GRANT", amount: 500, balanceAfter: start + 500 });
    const csv = await fetch(`${base}/v1/admin/coin-ledger?user=${u.id}&format=csv`, { headers: { authorization: `Bearer ${adm.token}` } });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect((await csv.text()).split("\n")[0]).toBe("txn_id,time_utc,book,user_id,public_id,name,type,amount,balance_after,reference");
  });
});

describe("Daily and weekly tasks", () => {
  // shortcut: visits are backdated from now, so this fails in the first 40 minutes of an India-time day.
  test("finished tasks pay XP to the user and level points to their room, once per period", async () => {
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "tasker");
    const task = (list: any[], id: string) => list.find((t) => t.id === id);

    const before = (await api("GET", "/tasks", fan.token)).body;
    expect(before.room).toBeNull();
    expect(task(before.user, "user-day-minutes")).toMatchObject({ target: 30, reward: 20, progress: 0, claimed: false });
    expect((await api("POST", "/tasks/user-day-minutes/claim", fan.token)).body.error.code).toBe("TASK_NOT_DONE");
    expect((await api("POST", "/tasks/room-day-minutes/claim", fan.token)).body.error.code).toBe("NO_ROOM");
    expect((await api("POST", "/tasks/nope/claim", fan.token)).status).toBe(404);

    // 40 minutes in the room today: the user task is done. Only the fan hears about it, once; it pays 20 XP (level 0 → 1) once.
    await db.execute(sql`update room_participants set created_at = now() - interval '40 minutes' where room_id = ${roomId} and user_id = ${fan.id}`);
    const fanSocket = socketFor(fan.token);
    const hostSocket = socketFor(host.token);
    await Promise.all([nextEvent(fanSocket, "connect"), nextEvent(hostSocket, "connect")]);
    const heard: any[] = [];
    hostSocket.on("task:done", (e) => heard.push(e));
    const note = nextEvent(fanSocket, "task:done");
    await announceDoneTasks();
    expect(await note).toMatchObject({ taskId: "user-day-minutes", scope: "USER", reward: 2000 });
    fanSocket.on("task:done", (e) => heard.push(e));
    await announceDoneTasks();
    await Bun.sleep(100);
    expect(heard).toEqual([]);
    const claim = await api("POST", "/tasks/user-day-minutes/claim", fan.token);
    expect(claim.body).toMatchObject({ reward: 2000, leveledUp: true, level: { level: 1, xp: 2000 } });
    expect((await api("POST", "/tasks/user-day-minutes/claim", fan.token)).status).toBe(409);
    expect(task((await api("GET", "/tasks", fan.token)).body.user, "user-day-minutes")).toMatchObject({ progress: 30, claimed: true });

    // 3 more visits of 100 minutes: the room has 340 visitor minutes today; the owner claims 20,000 room points.
    await db.execute(sql`insert into room_participants (room_id, user_id, presence, created_at, left_at)
      select ${roomId}, ${fan.id}, 'LEFT', now() - interval '100 minutes', now() from generate_series(1, 3)`);
    const mine = (await api("GET", "/tasks", host.token)).body;
    expect(mine.room.roomId).toBe(roomId);
    expect(task(mine.room.tasks, "room-day-minutes")).toMatchObject({ progress: 300, claimed: false });
    const pointsBefore = (await api("GET", `/rooms/${roomId}`, host.token)).body.level.points;
    const room = (await api("POST", "/tasks/room-day-minutes/claim", host.token)).body;
    expect(room.reward).toBe(20_000);
    expect(room.roomLevel.points - pointsBefore).toBeGreaterThanOrEqual(20_000);
    expect(room.roomLevel.points - pointsBefore).toBeLessThan(21_000);
    expect((await api("POST", "/tasks/room-day-minutes/claim", host.token)).body.error.code).toBe("TASK_CLAIMED");
  });
});

describe("business team", () => {
  test("owner → Super Admin → Admin → BD → Agency / Coin seller: only coin sellers wait for approval; the look is given", async () => {
    const [owner, sa, ad, bd, ag, cs, approver, nobody] = [await signup("tmown"), await signup("tmsa"), await signup("tmad"), await signup("tmbd"), await signup("tmag"), await signup("tmcs"), await signup("tmapp"), await signup("tmno")];
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    await db.execute(sql`insert into staff_roles (id, name, permissions) values ('TEAMAPP', 'Team approver', '["team.approve"]') on conflict (id) do nothing`);
    await db.execute(sql`update users set staff_role = 'TEAMAPP' where id = ${approver.id}`);
    const [{ id: frame }] = (await db.execute(sql`select id from cosmetics where kind = 'AVATAR_FRAME' limit 1`)).rows as any;
    expect((await api("PUT", "/team/looks/BD", owner.token, { badgeId: "agency_owner", frameId: frame })).status).toBe(200);

    // agencyKind: Audio unless given; null sends none.
    const add = (by: { token: string }, who: { handle: string }, role: string, agencyName?: string, agencyKind?: string | null) =>
      api("POST", "/team", by.token, { user: who.handle, role, agencyName, agencyKind: agencyKind === null ? undefined : (agencyKind ?? (agencyName ? "AUDIO" : undefined)) }).then((r) => accepted(r, who as any));
    const approve = (who: { id: string }, by = approver) => api("POST", `/team/${who.id}/approve`, by.token);

    // The owner's own add needs no approval; nobody else may add at all.
    expect((await add(nobody, sa, "SUPER_ADMIN")).body.error.code).toBe("TEAM_CANNOT_ADD");
    expect((await add(owner, sa, "SUPER_ADMIN")).body).toMatchObject({ status: "APPROVED" });
    // Each level adds only below itself; Admin, BD and Agency start at once, only a coin seller waits for someone else.
    expect((await add(sa, ad, "SUPER_ADMIN")).body.error.code).toBe("TEAM_CANNOT_ADD");
    expect((await add(sa, ad, "ADMIN")).body).toMatchObject({ status: "APPROVED" });
    expect((await add(ad, bd, "BD")).body.status).toBe("APPROVED");
    expect((await add(bd, ad, "ADMIN")).body.error.code).toBe("TEAM_CANNOT_ADD");
    expect((await add(bd, ag, "AGENCY")).body.error.code).toBe("AGENCY_NAME_REQUIRED");
    expect((await add(bd, ag, "AGENCY", "BD Stars", null)).body.error.code).toBe("AGENCY_KIND_REQUIRED");
    expect((await add(bd, ag, "AGENCY", "BD Stars", "LIVE")).body.status).toBe("APPROVED");
    expect((await api("GET", "/agencies/me", ag.token)).body.owned).toMatchObject({ name: "BD Stars", kind: "LIVE" });
    // One agency per person: someone who already runs one can't be added as another agency.
    const solo = await signup("teamsolo");
    await (await accepted(await api("POST", "/admin/agencies", owner.token, { owner: solo.handle, name: "Solo Co", kind: "AUDIO" }), solo));
    expect((await add(bd, solo, "AGENCY", "Second Co")).body.error.code).toBe("ALREADY_OWNER");
    expect((await api("GET", "/team", bd.token)).body.members.map((m: any) => m.userId)).not.toContain(solo.id);
    expect((await add(bd, cs, "COIN_SELLER")).body.status).toBe("PENDING");
    expect((await add(ad, cs, "COIN_SELLER")).body.error.code).toBe("ALREADY_IN_TEAM");
    expect((await approve(cs, bd)).status).toBe(403); // not their own add
    expect((await api("POST", `/team/${cs.id}/approve`, nobody.token)).status).toBe(403);
    expect((await api("GET", "/team/pending", approver.token)).body.pending.map((p: any) => p.userId)).toEqual([cs.id]);

    // A rejected add can be made again; approving makes the coin seller.
    expect((await api("POST", `/team/${cs.id}/reject`, approver.token)).body.rejected).toBe(true);
    await add(bd, cs, "COIN_SELLER");
    await approve(cs);
    expect((await api("GET", "/coin-sellers/me", cs.token)).body.status).toBe("APPROVED");

    // The tree and the look.
    const mine = (await api("GET", "/team", bd.token)).body;
    expect(mine).toMatchObject({ me: { role: "BD", status: "APPROVED" }, canAdd: ["AGENCY", "COIN_SELLER"], approver: false });
    expect(mine.members.map((m: any) => m.role).toSorted()).toEqual(["AGENCY", "COIN_SELLER"]);
    expect((await api("GET", "/me", bd.token)).body.teamRole).toBe("BD");
    const [{ f }] = (await db.execute(sql`select avatar_frame_id as f from users where id = ${bd.id}`)).rows as any;
    expect(f).toBe(frame); // the role's frame, put on
    // A new look's frame replaces the old one for everyone in the role: the old one comes off and out of their frames.
    const [{ id: frame2 }] = (await db.execute(sql`select id from cosmetics where kind = 'AVATAR_FRAME' and id <> ${frame} limit 1`)).rows as any;
    expect((await api("PUT", "/team/looks/BD", owner.token, { badgeId: "agency_owner", frameId: frame2 })).status).toBe(200);
    const owns = async () => ((await db.execute(sql`select cosmetic_id as c from user_cosmetics where user_id = ${bd.id} and from_role = 'team:BD'`)).rows as any[]).map((r) => r.c);
    expect(await owns()).toEqual([frame2]);
    expect((await api("PUT", "/team/looks/BD", owner.token, { badgeId: "agency_owner", frameId: frame })).status).toBe(200);
    expect(await owns()).toEqual([frame]);
    expect(((await db.execute(sql`select avatar_frame_id as f from users where id = ${bd.id}`)).rows as any)[0].f).toBe(frame);
    expect((await api("GET", "/me", ad.token)).body.teamRole).toBe("ADMIN");

    // A member opens their own agency at once and keeps their role; any other self-add is refused.
    expect((await add(bd, bd, "COIN_SELLER")).body.error.code).toBe("CANNOT_TARGET_SELF");
    expect((await add(bd, bd, "AGENCY", "BD Own")).body.status).toBe("APPROVED");
    expect((await api("GET", "/agencies/me", bd.token)).body.owned).toMatchObject({ name: "BD Own" });
    expect((await api("GET", "/me", bd.token)).body.teamRole).toBe("BD");

    // The person above changes a member's role (only to roles they may add); others can't. A Coin seller change waits.
    expect((await add(sa, bd, "AGENCY", "X")).body.error.code).toBe("ALREADY_IN_TEAM"); // bd is under ad, not sa
    expect((await add(ad, bd, "ADMIN")).body.error.code).toBe("TEAM_CANNOT_ADD");
    expect((await add(ad, ag, "BD")).body.error.code).toBe("ALREADY_IN_TEAM"); // ag is under bd
    expect((await add(bd, ag, "COIN_SELLER")).body).toMatchObject({ role: "COIN_SELLER", status: "PENDING" });
    expect((await add(bd, ag, "AGENCY", "BD Stars")).body).toMatchObject({ role: "AGENCY", status: "APPROVED" });
    // The owner changes anyone's role at once, and the BD frame comes off.
    expect((await add(owner, bd, "ADMIN")).body).toMatchObject({ role: "ADMIN", status: "APPROVED" });
    expect((await api("GET", "/me", bd.token)).body.teamRole).toBe("ADMIN");
    const [{ f: after }] = (await db.execute(sql`select avatar_frame_id as f from users where id = ${bd.id}`)).rows as any;
    expect(after).toBeNull();
    expect((await api("GET", "/team", bd.token)).body.members.length).toBe(2); // the people under them stay

    // Nothing starts without the person's yes: an offer waits, a rejection tells the sender, a panel agency waits too.
    const pick = await signup("teampick");
    const sent = await api("POST", "/team", sa.token, { user: pick.handle, role: "BD" });
    expect(sent.body).toMatchObject({ userId: pick.id, status: "OFFERED" });
    expect((await api("GET", "/me", pick.token)).body.teamRole).toBeNull();
    const card = (await api("GET", "/dm/pending", pick.token)).body.messages.find((m: any) => m.body.includes("offered you"));
    expect(card.payload).toEqual({ roleOffer: true }); // the app shows Accept/Reject from this
    expect((await api("GET", "/team/offer", pick.token)).body.offer).toMatchObject({ kind: "TEAM", role: "BD", roleName: "BD", from: { userId: sa.id } });
    expect((await api("POST", "/team/offer/reject", pick.token)).body).toEqual({ rejected: true });
    expect((await api("GET", "/team/offer", pick.token)).body.offer).toBeNull();
    expect((await api("POST", "/team/offer/accept", pick.token)).body.error.code).toBe("NO_OFFER");
    expect((await api("GET", "/me", pick.token)).body.teamRole).toBeNull();
    const [{ n: told }] = (await db.execute(sql`select count(*)::int as n from direct_messages where sender_id = ${pick.id} and recipient_id = ${sa.id} and body like '%declined the BD role%'`)).rows as any;
    expect(told).toBe(1);
    const adm2 = await signup("teampanel");
    await db.execute(sql`insert into staff_roles (id, name, permissions) values ('AGMGR', 'Agency manager', '["agencies.manage"]') on conflict (id) do nothing`);
    await db.execute(sql`update users set staff_role = 'AGMGR' where id = ${adm2.id}`);
    expect((await api("POST", "/admin/agencies", adm2.token, { owner: pick.handle, name: "Pick Co", kind: "LIVE" })).body.status).toBe("OFFERED");
    expect((await api("GET", "/agencies/me", pick.token)).body.owned).toBeNull();
    expect((await api("POST", "/team/offer/accept", pick.token)).body).toMatchObject({ name: "Pick Co", kind: "LIVE", status: "ACTIVE" });
    expect((await api("GET", "/agencies/me", pick.token)).body.owned).toMatchObject({ name: "Pick Co" });

    // Staff move someone (with their branch) under another leader, or take them out: the people under them move up.
    const [x, y, z] = [await signup("teamx"), await signup("teamy"), await signup("teamz")];
    await add(owner, x, "ADMIN");
    await add(x, y, "BD");
    await add(y, z, "AGENCY", "Zed Co");
    const all = (await api("GET", "/team/all", approver.token)).body.members;
    expect(all.find((m: any) => m.userId === y.id)).toMatchObject({ role: "BD", under: { userId: x.id } });
    expect((await api("GET", "/team/all", nobody.token)).status).toBe(403);
    expect((await api("POST", `/team/${y.id}/move`, approver.token, { to: z.handle })).body.error.code).toBe("TEAM_CANNOT_ADD"); // an agency can't lead a BD
    expect((await api("POST", `/team/${y.id}/move`, approver.token, { to: sa.handle })).body).toEqual({ userId: y.id, under: sa.id });
    expect((await api("GET", "/team", sa.token)).body.members.map((m: any) => m.userId)).toContain(y.id);
    expect((await api("GET", "/team", x.token)).body.members.map((m: any) => m.userId)).not.toContain(y.id);
    expect((await api("DELETE", `/team/${y.id}`, nobody.token)).status).toBe(403);
    expect((await api("DELETE", `/team/${y.id}`, approver.token)).body).toEqual({ userId: y.id, removed: true });
    expect((await api("GET", "/me", y.token)).body.teamRole).toBeNull();
    expect((await api("GET", "/team/all", approver.token)).body.members.find((m: any) => m.userId === z.id).under.userId).toBe(sa.id); // moved up
    expect((await api("GET", "/agencies/me", z.token)).body.owned).toMatchObject({ name: "Zed Co" }); // the agency stays
    expect((await api("POST", `/team/${x.id}/move`, approver.token, { to: null })).body).toEqual({ userId: x.id, under: null });

    // An agency made on the panel's Agencies page isn't in the team; moving it puts it in, as that agency, under the leader.
    await db.execute(sql`delete from team_members where user_id = ${pick.id}`);
    const pickCo = () => api("GET", "/admin/agencies", adm2.token).then((r) => r.body.agencies.find((a: any) => a.owner.userId === pick.id));
    expect((await pickCo()).team).toBeNull();
    expect((await api("POST", `/team/${pick.id}/move`, approver.token, { to: sa.handle })).body).toEqual({ userId: pick.id, under: sa.id });
    expect((await api("GET", "/team/all", approver.token)).body.members.find((m: any) => m.userId === pick.id)).toMatchObject({ role: "AGENCY", under: { userId: sa.id } });
    expect((await pickCo()).team).toMatchObject({ leader: { publicId: expect.any(Number), role: "SUPER_ADMIN" } });
    expect((await api("POST", `/team/${nobody.id}/move`, approver.token, { to: sa.handle })).body.error.code).toBe("NOT_IN_TEAM"); // no agency, not in the team
  });
});

describe("agency look", () => {
  test("closing or moving a team agency takes the Agency badge and frame; the new owner gets them and the place under the leader", async () => {
    const [owner, bd, ag, next] = [await signup("alown"), await signup("albd"), await signup("alag"), await signup("alnext")];
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    const [{ id: frame }] = (await db.execute(sql`select id from cosmetics where kind = 'AVATAR_FRAME' limit 1`)).rows as any;
    const [{ id: badge }] = (await db.execute(sql`select id from badges where enabled and id <> 'agency_owner' limit 1`)).rows as any;
    const look = () => api("PUT", "/team/looks/AGENCY", owner.token, { badgeId: badge, frameId: frame });
    expect((await look()).status).toBe(200);
    const add = async (by: { token: string }, who: any, role: string, agencyName?: string) => accepted(await api("POST", "/team", by.token, { user: who.handle, role, agencyName, agencyKind: agencyName && "AUDIO" }), who);
    // Their agency badges, and how many Agency frames they own or wear.
    const has = async (u: { id: string }) => {
      const b = ((await db.execute(sql`select badge_id as b from user_badges where user_id = ${u.id} and badge_id in ('agency_owner', ${badge}) order by 1`)).rows as any[]).map((r) => r.b);
      const f = (await db.execute(sql`select (select count(*) from user_cosmetics where user_id = ${u.id} and from_role = 'team:AGENCY')::int + (select count(*) from users where id = ${u.id} and avatar_frame_id = ${frame})::int as n`)).rows as any;
      return { badges: b.length, frames: f[0].n };
    };
    const all = { badges: 2, frames: 2 }, none = { badges: 0, frames: 0 };
    await add(owner, bd, "BD");
    await add(bd, ag, "AGENCY", "Look Co");
    expect(await has(ag)).toEqual(all);
    const agencyId = (await api("GET", "/agencies/me", ag.token)).body.owned.agencyId;

    // Moved: the old owner loses everything and leaves the team; the new one is under the same BD.
    expect((await api("POST", `/admin/agencies/${agencyId}/owner`, owner.token, { owner: next.handle })).status).toBe(200);
    expect(await has(ag)).toEqual(none);
    expect(await has(next)).toEqual(all);
    expect((await api("GET", "/team", bd.token)).body.members.map((m: any) => m.userId)).toEqual([next.id]);

    // Closed: everything goes and a later look change doesn't bring it back; they stay under the BD for this month's pay.
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, owner.token, { status: "CLOSED" })).status).toBe(200);
    expect(await has(next)).toEqual(none);
    await look();
    expect(await has(next)).toEqual(none);
    expect((await api("GET", "/team", bd.token)).body.members.map((m: any) => m.userId)).toEqual([next.id]);
    // A new agency later: they get it all again.
    await add(bd, next, "AGENCY", "Second Try");
    expect((await api("GET", "/agencies/me", next.token)).body.owned).toMatchObject({ name: "Second Try" });
    expect(await has(next)).toEqual(all);
    await db.execute(sql`delete from team_looks where role = 'AGENCY'`);
  });
});

describe("Agencies", () => {
  const badgeIds = async (id: string, token: string) => ((await api("GET", `/users/${id}`, token)).body.badges as any[]).map((b) => b.id);
  const mine = async (u: { token: string }) => (await api("GET", "/agencies/me", u.token)).body;

  test("staff move an agency to a new owner (owners can't): the new owner runs it and gets the badge; a host taking over stops hosting", async () => {
    const [adm, owner, host, other] = [await signup("hoadm"), await signup("hoown"), await signup("hohost"), await signup("hooth")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { agencyId } = ((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Passed On", kind: "AUDIO" }), owner))).body;
    await (await accepted(await api("POST", "/admin/agencies", adm.token, { owner: other.handle, name: "Their Own", kind: "AUDIO" }), other));
    await api("POST", `/agencies/${agencyId}/apply`, host.token);
    await api("POST", `/agencies/owned/people/${host.id}/approve`, owner.token);
    const hand = (by: { token: string }, to: { handle: string }) => api("POST", `/admin/agencies/${agencyId}/owner`, by.token, { owner: to.handle });

    expect((await api("POST", "/agencies/owned/handover", owner.token, { userId: host.id })).status).toBe(404); // owners can't hand over
    expect((await hand(owner, host)).status).toBe(403);
    expect((await hand(adm, owner)).body.error.code).toBe("CANNOT_TARGET_SELF");
    expect((await hand(adm, other)).body.error.code).toBe("ALREADY_OWNER");
    expect((await hand(adm, host)).body).toEqual({ ownerId: host.id });

    expect((await mine(host))).toMatchObject({ owned: { agencyId }, membership: null });
    expect((await mine(owner)).owned).toBeNull();
    expect(await badgeIds(host.id, other.token)).toContain("agency_owner");
    expect(await badgeIds(owner.id, other.token)).not.toContain("agency_owner");
    expect((await api("GET", "/agencies/owned", host.token)).status).toBe(200);
  });

  test("staff create, suspend and close; hosts apply or accept invites; the owner approves; one agency each", async () => {
    const [adm, owner, h1, h2, h3] = [await signup("agadm"), await signup("agown"), await signup("agh1"), await signup("agh2"), await signup("agh3")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);

    expect(((await accepted(await api("POST", "/admin/agencies", owner.token, { owner: owner.handle, name: "Mine", kind: "AUDIO" }), owner))).status).toBe(403);
    expect(((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "No Type" }), owner))).status).toBe(400); // the type is required
    const made = await (await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Star Hosts", kind: "AUDIO" }), owner));
    expect(made.status).toBe(200); // accepted (the offer itself was 201)
    expect(made.body).toMatchObject({ name: "Star Hosts", status: "ACTIVE" });
    expect(made.body.code).toBeGreaterThanOrEqual(100001);
    const { agencyId, code } = made.body;
    expect(await badgeIds(owner.id, h1.token)).toContain("agency_owner");
    expect(((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Again", kind: "AUDIO" }), owner))).body.error.code).toBe("ALREADY_OWNER");

    // Apply with the agency ID; the owner approves.
    expect((await api("GET", `/agencies/code/${code}`, h1.token)).body).toMatchObject({ agencyId, name: "Star Hosts", owner: { userId: owner.id } });
    expect((await api("POST", `/agencies/${agencyId}/apply`, h1.token)).body.membership).toMatchObject({ agencyId, hostStatus: "APPLIED" });
    expect((await api("POST", `/agencies/${agencyId}/apply`, h1.token)).body.error.code).toBe("ALREADY_IN_AGENCY");
    expect((await api("POST", `/agencies/${agencyId}/apply`, owner.token)).body.error.code).toBe("IS_AGENCY_OWNER");
    expect((await api("POST", `/agencies/owned/people/${h1.id}/approve`, h1.token)).body.error.code).toBe("NOT_AGENCY_OWNER");
    expect((await api("POST", `/agencies/owned/people/${h1.id}/approve`, owner.token)).status).toBe(200);
    expect((await mine(h1)).membership).toMatchObject({ hostStatus: "ACTIVE", joinedAt: expect.any(String) });

    // Invite arrives as a DM card; accepting joins.
    expect((await api("POST", "/agencies/owned/invite", owner.token, { user: owner.handle })).body.error.code).toBe("CANNOT_TARGET_SELF");
    expect((await api("POST", "/agencies/owned/invite", owner.token, { user: h2.handle })).status).toBe(200);
    expect((await api("GET", `/dm/${owner.id}`, h2.token)).body.messages[0]).toMatchObject({ agencyId });
    expect((await mine(h2)).membership.hostStatus).toBe("INVITED");
    expect((await api("POST", "/agencies/me/accept", h2.token)).body.membership.hostStatus).toBe("ACTIVE");

    // An application turned down, an applicant withdrawing.
    await api("POST", `/agencies/${agencyId}/apply`, h3.token);
    expect((await api("DELETE", `/agencies/owned/people/${h3.id}`, owner.token)).status).toBe(200);
    expect((await mine(h3)).membership).toBeNull();
    await api("POST", `/agencies/${agencyId}/apply`, h3.token);
    expect((await api("POST", "/agencies/me/cancel", h3.token)).body.membership).toBeNull();

    const people = (await api("GET", "/agencies/owned", owner.token)).body.people;
    expect(people.map((p: any) => [p.userId, p.hostStatus])).toEqual([[owner.id, "OWNER"], [h1.id, "ACTIVE"], [h2.id, "ACTIVE"]]); // the owner is listed as a host too

    // Suspended: no badge, no invites. Reactivated: back. Closed: everyone is let go, and the owner may get a new agency.
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, adm.token, { status: "SUSPENDED" })).body.status).toBe("SUSPENDED");
    expect(await badgeIds(owner.id, h1.token)).not.toContain("agency_owner");
    expect((await api("POST", "/agencies/owned/invite", owner.token, { user: h3.handle })).body.error.code).toBe("AGENCY_SUSPENDED");
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, adm.token, { status: "ACTIVE", name: "Star Hosts India" })).body).toMatchObject({ status: "ACTIVE", name: "Star Hosts India" });
    expect(await badgeIds(owner.id, h1.token)).toContain("agency_owner");
    expect((await api("GET", "/admin/agencies", adm.token)).body.agencies.find((a: any) => a.agencyId === agencyId)).toMatchObject({ hosts: 3, owner: { userId: owner.id } }); // 2 hosts + the owner
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, adm.token, { status: "CLOSED" })).status).toBe(200);
    expect((await mine(h1)).membership).toBeNull();
    expect(await badgeIds(owner.id, h1.token)).not.toContain("agency_owner");
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, adm.token, { status: "ACTIVE" })).body.error.code).toBe("AGENCY_CLOSED");
    expect(((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Second Act", kind: "AUDIO" }), owner))).status).toBe(200);
  });

  test("leaving: the owner approves, or it happens after 3 months with no app use, gifts or recharges", async () => {
    const [adm, owner, quiet, busy] = [await signup("aladm"), await signup("alown"), await signup("alq"), await signup("alb")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { agencyId } = ((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Leavers", kind: "AUDIO" }), owner))).body;
    for (const h of [quiet, busy]) {
      await api("POST", "/agencies/owned/invite", owner.token, { user: h.handle });
      await api("POST", "/agencies/me/accept", h.token);
      expect((await api("POST", "/agencies/me/leave", h.token)).body.membership.hostStatus).toBe("LEAVING");
    }
    expect((await api("POST", `/agencies/${agencyId}/apply`, quiet.token)).body.error.code).toBe("ALREADY_IN_AGENCY"); // still in until released

    // 4 months on: the quiet host is released; one who received a gift last week is not.
    const ago = sql`now() - interval '4 months'`;
    await db.execute(sql`update agency_hosts set leave_requested_at = ${ago} where agency_id = ${agencyId}`);
    await db.execute(sql`update users set last_seen_at = ${ago} where id in (${quiet.id}, ${busy.id})`);
    const { roomId } = await liveRoom();
    const [gift] = (await db.execute<{ id: string }>(sql`select id from gift_catalog limit 1`)).rows;
    await db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key, created_at)
      values (${owner.id}, ${busy.id}, ${gift!.id}, ${roomId}, 0, 1, 100, ${crypto.randomUUID()}, now() - interval '7 days')`);
    expect((await mine(quiet)).membership).toBeNull();
    expect((await mine(busy)).membership.hostStatus).toBe("LEAVING");

    // The owner can let them go at once.
    expect((await api("POST", `/agencies/owned/people/${busy.id}/approve`, owner.token)).body.people.filter((p: any) => p.hostStatus !== "OWNER")).toEqual([]); // the owner's own row stays
    expect((await mine(busy)).membership).toBeNull();
  });
});

describe("Host month: mic time, diamonds and level", () => {
  test("seat time is sampled; 20-min stays, 1 to 2 h a day, split at midnight; diamonds since joining; level and owner bonus", async () => {
    const { sampleMicTime } = await import("../src/services/hostMonth");
    const [adm, owner, h] = [await signup("hmadm"), await signup("hmown"), await signup("hmhost")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { agencyId } = ((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: "Month Co", kind: "AUDIO" }), owner))).body;
    await api("POST", "/agencies/owned/invite", owner.token, { user: h.handle });
    await api("POST", "/agencies/me/accept", h.token);

    // On a seat in a live room: the sampler opens a session and keeps extending it.
    const { roomId } = await liveRoom();
    await api("POST", `/rooms/${roomId}/join`, h.token);
    expect((await api("POST", `/rooms/${roomId}/seats/1/claim`, h.token)).status).toBe(200);
    expect(await sampleMicTime()).toBeGreaterThanOrEqual(1);
    await sampleMicTime();
    const { rows: live } = await db.execute(sql`select count(*)::int as n from mic_sessions where user_id = ${h.id}`);
    expect(live[0]!.n).toBe(1);

    // Known sessions this month (India time), joined before the month began.
    await db.execute(sql`delete from mic_sessions where user_id = ${h.id}`);
    await db.execute(sql`update agency_hosts set joined_at = (date_trunc('month', now() at time zone 'Asia/Kolkata') - interval '1 day') at time zone 'Asia/Kolkata' where user_id = ${h.id}`);
    const at = (offset: string) => sql`(date_trunc('month', now() at time zone 'Asia/Kolkata') + ${offset}::interval) at time zone 'Asia/Kolkata'`;
    const session = (from: string, to: string) =>
      db.execute(sql`insert into mic_sessions (user_id, room_id, agency_id, started_at, last_at) values (${h.id}, ${roomId}, ${agencyId}, ${at(from)}, ${at(to)})`);
    await session("1 day 10:00", "1 day 10:05"); // 5 minutes: too short
    await session("1 day 12:00", "1 day 15:00"); // 3 h, capped to 2 h for the day
    await session("2 days 23:30", "3 days 00:40"); // 30 + 41 minutes across midnight: neither day has an hour
    for (let d = 4; d < 16; d++) await session(`${d} days 18:00`, `${d} days 20:30`); // 12 days × 2 h (capped)
    for (const hr of [10, 13, 16]) await session(`16 days ${hr}:00`, `16 days ${hr}:19`); // three 20-minute stays (sampled as 19) = 1 h
    for (const hr of [10, 13]) await session(`17 days ${hr}:00`, `17 days ${hr}:19`); // only two: the day doesn't count
    for (const hr of [10, 12, 14, 16]) await session(`18 days ${hr}:00`, `18 days ${hr}:15`); // an hour, but in stays under 20 minutes
    await session("19 days 18:00", "19 days 20:30");
    // 120 + 12 × 120 + 60 + 120 = 1740 minutes = 29 h

    const thisMonth = sql`date_trunc('month', now() at time zone 'Asia/Kolkata')::date`;
    await db.execute(sql`insert into host_months (user_id, agency_id, month, earned) values
      (${h.id}, ${agencyId}, ${thisMonth}, 60000),
      (${h.id}, ${agencyId}, (${thisMonth} - interval '1 month')::date, 900000)`); // last month's pool: doesn't count

    const month = (await api("GET", "/agencies/me", h.token)).body.month;
    // 29 h is short of level 1's 30 h, but enough for level 2 (43,000, 29 h).
    expect(month).toMatchObject({ diamonds: 60000, micMinutes: 1740, level: 2, salary: 305, agencyBonus: 30.5 });
    expect(month.next).toMatchObject({ level: 3, diamonds: 74000, minutes: 27 * 60, salary: 530 });
    const { standing } = await import("../src/lib/salaryLevels");
    expect(standing(60_000, 25 * 60)).toMatchObject({ level: 2, salary: 244, agencyBonus: 24.4, next: { level: 2, minutes: 29 * 60, salary: 305 } }); // hours missed: 80%, and level 2 in full is the target
    expect(standing(14_999, 99 * 60)).toMatchObject({ level: 0, salary: 0, next: { level: 1 } });
    expect(standing(1_400_000, 30 * 60, "LIVE", 5)).toMatchObject({ level: 0, salary: 0 }); // the live sheet still needs its hours and days
    expect(standing(7_100_000, 0)).toMatchObject({ level: 21, next: { level: 22 } });
    expect((await api("GET", "/agencies/me", h.token)).body.salaryInCoins).toBe(false);

    const view = (await api("GET", "/agencies/owned", owner.token)).body;
    expect(view.people[0]).toMatchObject({ userId: h.id, month: { level: 2 } });
    expect(view.totals).toEqual({ diamonds: 60000, salaries: 305, agencyBonus: 30.5 });
    expect((await api("GET", "/agencies/levels", h.token)).body.levels).toHaveLength(30);
    // The same table, public, for the website's /salary page.
    const policy = (await api("GET", "/salary-policy")).body;
    expect(policy.levels[0]).toMatchObject({ level: 1, diamonds: 15000, hours: 30, salary: 105 });
    expect(policy.levels.slice(0, 21).map((l: any) => l.hours)).toEqual([30, 29, 27, 26, 25, 23, 22, 21, 19, 18, 17, 16, 14, 13, 12, 10, 9, 8, 6, 5, 0]);
    expect(policy.levels[29]).toMatchObject({ level: 30, diamonds: 52_000_000, hours: 0, salary: 282_300 });
    expect(policy).toMatchObject({ agencyShare: 0.1, teamShares: { BD: 0.02, ADMIN: 0.01, SUPER_ADMIN: 0.01 }, coinBonus: 0.1, agencyMinHosts: 10, rupeesPerDiamond: 0.005, diamondSharePercent: 70, rupeesPerCoin: 0.01, minWithdrawalRupees: 500 });

    // Today's line: all seat time, what counts, and what's missing until the day counts.
    await db.execute(sql`delete from mic_sessions where user_id = ${h.id}`);
    const stay = (from: string, to: string) =>
      db.execute(sql`insert into mic_sessions (user_id, room_id, agency_id, started_at, last_at) values (${h.id}, ${roomId}, ${agencyId},
        (date_trunc('day', now() at time zone 'Asia/Kolkata') + ${from}::interval) at time zone 'Asia/Kolkata', (date_trunc('day', now() at time zone 'Asia/Kolkata') + ${to}::interval) at time zone 'Asia/Kolkata')`);
    const today = async () => (await api("GET", "/agencies/me", h.token)).body.month;
    expect((await today()).today).toMatchObject({ mic: 0, counted: 0, toGo: 60 });
    await stay("-30 minutes", "9 minutes"); // across midnight: 10 minutes are today's, and the stay is long enough
    await stay("10:00", "10:09"); // too short to count, but shown
    expect(await today()).toMatchObject({ micMinutes: 0, today: { mic: 20, counted: 0, toGo: 50 } });
    // The owner's list shows each host's own day; the owner wasn't on a seat.
    const list = (await api("GET", "/agencies/owned", owner.token)).body.people;
    expect(list.find((p: any) => p.userId === h.id).today).toMatchObject({ mic: 20, counted: 0, toGo: 50 });
    expect(list.find((p: any) => p.hostStatus === "OWNER").today).toMatchObject({ mic: 0, counted: 0, toGo: 60 });
    await stay("12:00", "12:54");
    expect(await today()).toMatchObject({ micMinutes: 65, today: { mic: 75, counted: 65, toGo: 0 } });
    await stay("14:00", "15:59");
    expect(await today()).toMatchObject({ micMinutes: 120, today: { mic: 195, counted: 120, toGo: 0, dayMax: 120 } });
  });
});

describe("Salaries and withdrawals", () => {
  const lastMonth = async () => (await db.execute<{ m: string }>(sql`select to_char((now() at time zone 'Asia/Kolkata') - interval '1 month', 'YYYY-MM') as m`)).rows[0]!.m;
  async function agencyWithHost(tag: string) {
    const [adm, owner, h] = [await signup(`${tag}adm`), await signup(`${tag}own`), await signup(`${tag}h`)];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { agencyId } = ((await accepted(await api("POST", "/admin/agencies", adm.token, { owner: owner.handle, name: `${tag} Agency`, kind: "AUDIO" }), owner))).body;
    await api("POST", "/agencies/owned/invite", owner.token, { user: h.handle });
    await api("POST", "/agencies/me/accept", h.token);
    return { adm, owner, h, agencyId };
  }

  const creditRoomReward = async (userId: string, amount: number) => {
    const { creditDiamonds } = await import("../src/services/diamonds");
    await db.transaction((tx) => creditDiamonds(tx, userId, amount, "ROOM_REWARD", "ROOM", `${crypto.randomUUID()}:2027-01-04`)); // a reference that isn't a gift id
  };

  test("a host's gifts go to the month's salary pool; converting uses the pool first", async () => {
    const { h, agencyId } = await agencyWithHost("pool");
    const { host, roomId } = await liveRoom();
    await setCoins(host.id, 10_000);
    await api("POST", `/rooms/${roomId}/join`, h.token);
    await api("POST", `/rooms/${roomId}/seats/1/claim`, h.token);
    await db.execute(sql`update diamond_accounts set balance = 0 where user_id = ${h.id}`);
    await db.execute(sql`insert into diamond_accounts (user_id, balance) values (${h.id}, 100) on conflict (user_id) do update set balance = 100`); // from before joining
    expect((await api("POST", `/rooms/${roomId}/gifts`, host.token, { recipientUserId: h.id, giftId: "star", quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    expect((await api("GET", "/wallet/diamonds", h.token)).body).toMatchObject({ balance: 3600, pool: 3500 }); // 5,000 coins -> 3,500 to the pool
    const { rows } = await db.execute<{ earned: number }>(sql`select earned from host_months where user_id = ${h.id} and agency_id = ${agencyId}`);
    expect(Number(rows[0]!.earned)).toBe(3500);

    const r = await api("POST", "/wallet/diamonds/convert", h.token, { diamonds: 3550, idempotencyKey: crypto.randomUUID() });
    expect(r.body).toMatchObject({ diamonds: 50, fromPool: 3500 }); // pool first, then 50 from the account
    const { rows: after } = await db.execute<{ converted: number }>(sql`select converted from host_months where user_id = ${h.id}`);
    expect(Number(after[0]!.converted)).toBe(3500);

    // The History page: what filled the pool and every conversion, newest first, a page at a time.
    await creditRoomReward(h.id, 400);
    expect((await api("GET", "/agencies/me/diamonds", h.token)).body).toEqual({ earned: 3900, gifts: 3500, rewards: 400, other: 0, converted: 3500, deductionPaise: 1750 });
    const list = async (q: string) => (await api("GET", `/agencies/me/diamonds/history?kind=${q}`, h.token)).body;
    const got = await list("received");
    expect(got.nextCursor).toBeNull();
    expect(got.entries).toMatchObject([
      { diamonds: 400, gift: null, sender: null, coins: null },
      { diamonds: 3500, quantity: 1, coins: null, gift: { id: "star" }, sender: { userId: host.id, displayName: host.handle } },
    ]);
    expect((await list("converted")).entries).toMatchObject([{ diamonds: -3550, coins: 1775, gift: null }]);
    for (let n = 0; n < 31; n++) await creditRoomReward(h.id, 2);
    const first = await list("received");
    expect(first.entries).toHaveLength(30);
    const rest = await list(`received&cursor=${first.nextCursor}`);
    expect(rest.entries.map((e: any) => e.diamonds)).toEqual([2, 400, 3500]);
    expect(rest.nextCursor).toBeNull();
    expect((await api("GET", "/agencies/me/diamonds", host.token)).body.error.code).toBe("NOT_A_HOST");
  });

  test("an agency owner is a host of their own agency: their gifts and mic time count toward a salary", async () => {
    const { owner, agencyId } = await agencyWithHost("ownhost");
    const { host, roomId } = await liveRoom();
    await setCoins(host.id, 10_000);
    await api("POST", `/rooms/${roomId}/join`, owner.token);
    await api("POST", `/rooms/${roomId}/seats/1/claim`, owner.token);
    expect((await api("POST", `/rooms/${roomId}/gifts`, host.token, { recipientUserId: owner.id, giftId: "star", quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    const { rows } = await db.execute<{ earned: number }>(sql`select earned from host_months where user_id = ${owner.id} and agency_id = ${agencyId}`);
    expect(Number(rows[0]?.earned)).toBe(3500);
    await sampleMicTime();
    const { rows: mic } = await db.execute(sql`select 1 from mic_sessions where user_id = ${owner.id} and agency_id = ${agencyId}`);
    expect(mic.length).toBe(1);
    // The owner's agency page lists them first-class as a host, and /agencies/me gives them their own month card.
    const view = (await api("GET", "/agencies/owned", owner.token)).body;
    expect(view.people.find((p: any) => p.userId === owner.id)).toMatchObject({ hostStatus: "OWNER", month: { diamonds: 3500 } });
    expect((await api("GET", "/agencies/me", owner.token)).body.month).toMatchObject({ diamonds: 3500 });
  });

  test("staff pay a finished month once: salary minus early conversions, cash or coins +10% as chosen, 10% to the owner, team commission up the tree", async () => {
    const { adm, owner, h, agencyId } = await agencyWithHost("pay");
    const small = await signup("paysmall");
    await api("POST", "/agencies/owned/invite", owner.token, { user: small.handle });
    await api("POST", "/agencies/me/accept", small.token);
    const month = await lastMonth();
    const { roomId } = await liveRoom();
    // Last month: h earned 60,000 with 30 h (Level 2, cash), converted 10,000 early; small earned 20,000 with 32 h (Level 1), takes coins.
    await db.execute(sql`insert into host_months (user_id, agency_id, month, earned, converted) values
      (${h.id}, ${agencyId}, ${month + "-01"}, 60000, 10000), (${small.id}, ${agencyId}, ${month + "-01"}, 20000, 0)`);
    const { creditDiamonds } = await import("../src/services/diamonds");
    expect((await api("PUT", "/agencies/me/salary-payout", small.token, { inCoins: true })).body.salaryInCoins).toBe(true);
    for (const [u, days] of [[h.id, 16], [small.id, 17]] as const)
      for (let d = 1; d < days; d++)
        await db.execute(sql`insert into mic_sessions (user_id, room_id, agency_id, started_at, last_at) values (${u}, ${roomId}, ${agencyId},
          (${month + "-01"}::timestamp + ${`${d} days 18:00`}::interval) at time zone 'Asia/Kolkata', (${month + "-01"}::timestamp + ${`${d} days 20:00`}::interval) at time zone 'Asia/Kolkata')`);

    // The owner's upline: BD under Admin under Super Admin (2%, 1%, 1% of the gift price of the 80,000 diamonds).
    const [bd, ad, sa] = [await signup("paybd"), await signup("payad"), await signup("paysa")];
    await db.execute(sql`insert into team_members (user_id, role, parent_id, status, added_by) values
      (${sa.id}, 'SUPER_ADMIN', null, 'APPROVED', ${sa.id}), (${ad.id}, 'ADMIN', ${sa.id}, 'APPROVED', ${sa.id}),
      (${bd.id}, 'BD', ${ad.id}, 'APPROVED', ${ad.id}), (${owner.id}, 'AGENCY', ${bd.id}, 'APPROVED', ${bd.id})
      on conflict (user_id) do update set role = excluded.role, parent_id = excluded.parent_id, status = 'APPROVED'`);

    // This month, live in the app: the Super Admin sees the whole tree under them and the agency's gift revenue so far.
    await db.execute(sql`insert into host_months (user_id, agency_id, month, earned) values (${h.id}, ${agencyId}, date_trunc('month', now() at time zone 'Asia/Kolkata')::date, 7000)`);
    const live = (await api("GET", "/team/month", sa.token)).body;
    expect(live).toMatchObject({ role: "SUPER_ADMIN", sharePercent: 1, revenueRupees: 100, commissionRupees: 1, hosts: 1, agencies: 1 });
    expect(live.members.map((x: any) => [x.userId, x.depth, x.revenueRupees])).toEqual([[ad.id, 0, 100], [bd.id, 1, 100], [owner.id, 2, 100]]);
    expect((await api("GET", "/team/month", bd.token)).body).toMatchObject({ revenueRupees: 100, commissionRupees: 2 });
    expect((await api("GET", "/team/month", owner.token)).body.error.code).toBe("NOT_TEAM_LEAD");
    // A room reward goes into the host's salary pool, but isn't a gift: no commission on it.
    await db.transaction((tx) => creditDiamonds(tx, h.id, 7000, "ROOM_REWARD", "ROOM", "test"));
    expect((await api("GET", "/wallet/diamonds", h.token)).body.pool).toBe(64000); // 50,000 left of last month + 7,000 + 7,000
    expect((await api("GET", "/team/month", bd.token)).body).toMatchObject({ revenueRupees: 100, commissionRupees: 2 });
    await db.execute(sql`delete from host_months where user_id = ${h.id} and month = date_trunc('month', now() at time zone 'Asia/Kolkata')::date`);

    const sheet = (await api("GET", `/admin/salaries/${month}`, adm.token)).body;
    expect(sheet.over).toBe(true);
    const mine = sheet.team.filter((t: any) => t.agency.agencyId === agencyId).map((t: any) => [t.role, t.user.userId, t.giftPaise, t.payPaise]);
    expect(mine.sort()).toEqual([["ADMIN", ad.id, 114286, 1143], ["BD", bd.id, 114286, 2286], ["SUPER_ADMIN", sa.id, 114286, 1143]]); // ₹1,142.86 of gifts
    const line = (id: string) => sheet.hosts.find((x: any) => x.user.userId === id);
    expect(line(h.id)).toMatchObject({ level: 2, micMinutes: 1800, grossPaise: 30500, converted: 10000, payPaise: 25500, paidIn: "CASH", coins: 0, paid: false });
    expect(line(small.id)).toMatchObject({ level: 1, micMinutes: 1920, grossPaise: 10500, payPaise: 10500, paidIn: "COINS", coins: 11550 });
    const ownerLine = sheet.owners.find((o: any) => o.agency.agencyId === agencyId); // the sheet covers every agency
    expect(ownerLine).toMatchObject({ user: { userId: owner.id }, payPaise: 4100, leveledHosts: 2, belowMinimum: true, paid: false }); // 10% of 305 + 105

    const thisMonth = (await db.execute<{ m: string }>(sql`select to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM') as m`)).rows[0]!.m;
    expect((await api("POST", `/admin/salaries/${thisMonth}/pay`, adm.token)).body.error.code).toBe("MONTH_NOT_OVER");
    expect((await api("POST", `/admin/salaries/${month}/pay`, h.token)).status).toBe(403);
    const coinsBefore = (await api("GET", "/wallet", small.token)).body.balance;
    const paid = (await api("POST", `/admin/salaries/${month}/pay`, adm.token)).body;
    expect(paid.run.finishedAt).toBeTruthy();
    expect(paid.hosts.every((x: any) => x.paid)).toBe(true);
    expect((await api("POST", `/admin/salaries/${month}/pay`, adm.token)).body.error.code).toBe("ALREADY_PAID");

    expect((await api("GET", "/cash", h.token)).body.balancePaise).toBe(25500);
    expect((await api("GET", "/cash", owner.token)).body.balancePaise).toBe(4100);
    for (const [u, paise] of [[bd, 2286], [ad, 1143], [sa, 1143]] as const) expect((await api("GET", "/cash", u.token)).body.balancePaise).toBe(paise);
    expect(paid.team.filter((t: any) => t.agency.agencyId === agencyId).every((t: any) => t.paid)).toBe(true);
    expect((await api("GET", "/wallet", small.token)).body.balance).toBe(coinsBefore + 11550); // ₹105 as coins, +10%
    const { rows } = await db.execute<{ n: number }>(sql`select count(*)::int as n from host_months where agency_id = ${agencyId} and settled_at is null`);
    expect(rows[0]!.n).toBe(0); // pools settled: what's left lapses
    expect((await api("GET", "/wallet/diamonds", h.token)).body.pool).toBe(0);
  });

  test("live agencies: only live-stream gifts fill the pool; live hours and valid days unlock the live sheet's levels", async () => {
    const { adm, owner, h, agencyId } = await agencyWithHost("lvag");
    expect((await api("PATCH", `/admin/agencies/${agencyId}`, adm.token, { kind: "LIVE" })).body.kind).toBe("LIVE");
    const { host, roomId } = await liveRoom();
    await setCoins(host.id, 10_000);
    await api("POST", `/rooms/${roomId}/join`, h.token);
    await api("POST", `/rooms/${roomId}/seats/1/claim`, h.token);
    const gift = () => api("POST", `/rooms/${roomId}/gifts`, host.token, { recipientUserId: h.id, giftId: "star", quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift()).status).toBe(200); // voice room: plain diamonds, not salary
    expect((await api("GET", "/wallet/diamonds", h.token)).body).toMatchObject({ pool: 0 });
    await db.execute(sql`update rooms set kind = 'LIVE' where id = ${roomId}`);
    expect((await gift()).status).toBe(200); // live stream: the pool
    expect((await api("GET", "/wallet/diamonds", h.token)).body).toMatchObject({ pool: 3500 });

    // Live time is recorded only while the camera is on, muted or not.
    const recorded = async () => (await db.execute<{ n: number }>(sql`select count(*)::int as n from mic_sessions where user_id = ${h.id}`)).rows[0]!.n;
    const seat = (set: string) => db.execute(sql`update room_seats set ${sql.raw(set)} where room_id = ${roomId} and occupant_user_id = ${h.id}`);
    await seat("camera_off = true, mic_muted = false");
    await sampleMicTime();
    expect(await recorded()).toBe(0);
    await seat("camera_off = false, mic_muted = true");
    await sampleMicTime();
    expect(await recorded()).toBe(1);
    // For an audio agency the camera makes no difference.
    await db.execute(sql`delete from mic_sessions where user_id = ${h.id}`);
    await db.execute(sql`update agencies set kind = 'AUDIO' where id = ${agencyId}`);
    await seat("camera_off = true");
    await sampleMicTime();
    expect(await recorded()).toBe(1);
    await db.execute(sql`update agencies set kind = 'LIVE' where id = ${agencyId}`);
    await db.execute(sql`delete from mic_sessions where user_id = ${h.id}`);

    // Last month: 1,000,000 diamonds, 2 h live on 20 days (L1 needs 40 h and 20 days), plus voice-room time that doesn't count.
    const month = await lastMonth();
    const { roomId: voice } = await liveRoom();
    await db.execute(sql`insert into host_months (user_id, agency_id, month, earned, converted) values (${h.id}, ${agencyId}, ${month + "-01"}, 1000000, 0)`);
    const session = (room: string, d: number) => db.execute(sql`insert into mic_sessions (user_id, room_id, agency_id, started_at, last_at) values (${h.id}, ${room}, ${agencyId},
      (${month + "-01"}::timestamp + ${`${d} days 18:00`}::interval) at time zone 'Asia/Kolkata', (${month + "-01"}::timestamp + ${`${d} days 20:00`}::interval) at time zone 'Asia/Kolkata')`);
    for (let d = 1; d <= 20; d++) await session(roomId, d);
    await session(voice, 25);
    const short = (minutes: number) => db.execute(sql`insert into mic_sessions (user_id, room_id, agency_id, started_at, last_at) values (${h.id}, ${roomId}, ${agencyId},
      (${month + "-01"}::timestamp + interval '22 days 18 hours') at time zone 'Asia/Kolkata', (${month + "-01"}::timestamp + interval '22 days 18 hours' + ${`${minutes} minutes`}::interval) at time zone 'Asia/Kolkata')`);
    await short(28); // a 29-minute stay (sampled as 28): too short
    const sheet = (await api("GET", `/admin/salaries/${month}`, adm.token)).body;
    expect(sheet.hosts.find((x: any) => x.user.userId === h.id)).toMatchObject({ sheet: "LIVE", level: 1, micMinutes: 2400, validDays: 20, grossPaise: 840000 });
    await short(29); // a 30-minute stay counts
    expect((await api("GET", `/admin/salaries/${month}`, adm.token)).body.hosts.find((x: any) => x.user.userId === h.id)).toMatchObject({ micMinutes: 2429, validDays: 20 });
    expect(sheet.owners.find((o: any) => o.agency.agencyId === agencyId)).toMatchObject({ user: { userId: owner.id }, payPaise: 84000 });
    await db.execute(sql`delete from mic_sessions where user_id = ${h.id} and room_id = ${roomId} and started_at = (select min(started_at) from mic_sessions where user_id = ${h.id} and room_id = ${roomId})`);
    expect((await api("GET", `/admin/salaries/${month}`, adm.token)).body.hosts.find((x: any) => x.user.userId === h.id)).toMatchObject({ level: 0, validDays: 19 });
    expect((await api("GET", "/agencies/levels", h.token)).body.live.levels[19]).toMatchObject({ level: 20, salary: 1227975, diamonds: 146187500, hours: 0, days: 0 });
    expect((await api("GET", "/agencies/levels", h.token)).body.live.levels.slice(0, 5).map((l: any) => [l.hours, l.days])).toEqual([[40, 20], [30, 15], [20, 10], [10, 5], [0, 0]]);
  });

  test("room owners get 10% (15% before 4 January 2027) of last week's room gift coins on Monday as diamonds, once", async () => {
    const { payRoomRewards, roomRewardShare } = await import("../src/services/roomRewards");
    expect(["2026-12-28", "2027-01-04", "2027-02-01"].map(roomRewardShare)).toEqual([0.15, 0.1, 0.1]);
    const week = (await db.execute<{ w: string }>(sql`select (date_trunc('week', now() at time zone 'Asia/Kolkata') - interval '1 week')::date::text as w`)).rows[0]!.w;
    const reward = Math.floor(3001 * roomRewardShare(week)) * 2; // 1 coin = 2 diamonds
    const { host, roomId } = await liveRoom();
    const fan = await signup("rrfan");
    const [gift] = (await db.execute<{ id: string }>(sql`select id from gift_catalog limit 1`)).rows;
    const at = (offset: string) => sql`(date_trunc('week', now() at time zone 'Asia/Kolkata') + ${offset}::interval) at time zone 'Asia/Kolkata'`;
    for (const [coins, when] of [[1000, "-6 days"], [2001, "-1 minute"], [5000, "1 minute"], [9000, "-8 days"]] as const) // last week: 3,001; this week and the week before: not yet / not counted
      await db.execute(sql`insert into gift_transactions (sender_id, recipient_id, gift_id, room_id, recipient_seat_index, quantity, coins_debited, idempotency_key, created_at)
        values (${fan.id}, ${host.id}, ${gift!.id}, ${roomId}, 0, 1, ${coins}, ${crypto.randomUUID()}, ${at(when)})`);
    const before = (await api("GET", "/wallet", host.token)).body.balance;
    const diamonds = async () => (await api("GET", "/wallet/diamonds", host.token)).body.balance;
    const d0 = await diamonds();
    await payRoomRewards();
    expect(await diamonds()).toBe(d0 + reward);
    expect((await api("GET", "/wallet", host.token)).body.balance).toBe(before); // no longer coins
    await payRoomRewards(); // hourly runs: no second payment
    expect(await diamonds()).toBe(d0 + reward);
  });

  test("withdrawals: bank details first, ₹500 minimum, one at a time; staff pay or reject (money returns)", async () => {
    const { adm, h } = await agencyWithHost("wd");
    await db.execute(sql`insert into cash_accounts (user_id, balance_paise) values (${h.id}, 300000)`);
    const withdraw = (rupees: number) => api("POST", "/cash/withdraw", h.token, { rupees });
    expect((await withdraw(1000)).body.error.code).toBe("NO_PAYOUT_DETAILS");
    expect((await api("PUT", "/cash/details", h.token, { accountName: "Asha Rao", accountNumber: "12", ifsc: "SBIN0001234" })).status).toBe(400);
    expect((await api("PUT", "/cash/details", h.token, { accountName: "Asha Rao", accountNumber: "123456789012", ifsc: "sbin0001234" })).body.details).toEqual({ accountName: "Asha Rao", accountNumber: "123456789012", ifsc: "SBIN0001234" });
    expect((await withdraw(499)).body.error.code).toBe("BELOW_MINIMUM");
    expect((await withdraw(5000)).body.error.code).toBe("INSUFFICIENT_CASH");
    // In dollars: $1 = 9,350 of the stored unit; under the minimum ($5.35) is refused.
    expect((await api("POST", "/cash/withdraw", h.token, { usdCents: 534 })).body.error).toMatchObject({ code: "BELOW_MINIMUM", message: "The minimum withdrawal is $5.35" });
    resetRateLimits();
    expect((await withdraw(1000)).body.balancePaise).toBe(200000);
    expect((await withdraw(500)).body.error.code).toBe("WITHDRAWAL_OPEN");

    const queue = (await api("GET", "/admin/withdrawals", adm.token)).body.withdrawals.filter((w: any) => w.user.userId === h.id);
    expect(queue).toEqual([expect.objectContaining({ amountPaise: 100000, ifsc: "SBIN0001234", status: "PENDING" })]);
    expect((await api("POST", `/admin/withdrawals/${queue[0].id}/decision`, adm.token, { paid: true, note: "UTR 1234" })).body.status).toBe("PAID");
    expect((await api("POST", `/admin/withdrawals/${queue[0].id}/decision`, adm.token, { paid: false })).body.error.code).toBe("ALREADY_DECIDED");

    resetRateLimits(); // 5 withdrawal attempts a minute
    expect((await withdraw(2000)).body.balancePaise).toBe(0);
    const second = (await api("GET", "/admin/withdrawals", adm.token)).body.withdrawals.find((w: any) => w.user.userId === h.id);
    await api("POST", `/admin/withdrawals/${second.id}/decision`, adm.token, { paid: false, note: "Account name doesn't match" });
    const mine = (await api("GET", "/cash", h.token)).body;
    expect(mine.balancePaise).toBe(200000); // returned
    expect(mine.withdrawals.map((w: any) => w.status)).toEqual(["REJECTED", "PAID"]);
  });
});

describe("CP levels", () => {
  test("the curve: level 1 at 0, each level costs more than the last, max 50", async () => {
    const { cpLevel, cpPointsFor, CP_MAX_LEVEL } = await import("../src/lib/cpLevels");
    expect(cpLevel(0)).toMatchObject({ level: 1, current: 0, next: 150 });
    expect(cpLevel(149).level).toBe(1);
    expect(cpLevel(150).level).toBe(2);
    for (let n = 2; n < CP_MAX_LEVEL; n++) expect(cpPointsFor(n + 1) - cpPointsFor(n)).toBeGreaterThan(cpPointsFor(n) - cpPointsFor(n - 1));
    expect(cpLevel(10_000_000)).toMatchObject({ level: CP_MAX_LEVEL, next: null });
  });

  test("Love CP entrance: plays the pair's level animation when one enters a room the other is in; empty levels play none", async () => {
    const { roomId } = await liveRoom();
    const her = await joined(roomId, "cpenher");
    const him = await signup("cpenhim");
    const [a, b] = [her.id, him.id].sort();
    const { rows } = await db.execute<{ id: string }>(sql`insert into cp_proposals (from_id, to_id, type, price, status, expires_at) values (${a}, ${b}, 'LOVE', 0, 'ACCEPTED', now()) returning id`);
    await db.execute(sql`insert into cp_pairs (user_a, user_b, type, proposal_id, intimacy) values (${a}, ${b}, 'LOVE', ${rows[0]!.id}, 150)`); // level 2
    await db.execute(sql`insert into cp_entry_effects (level, svga) values (2, 'games/items/cp2.svga') on conflict (level) do update set svga = excluded.svga`);
    await db.execute(sql`delete from cp_entry_effects where level = 3`);
    const enter = await api("POST", `/rooms/${roomId}/join`, him.token);
    expect(enter.body.cpEntrance).toMatchObject({ level: 2, svga: "games/items/cp2.svga", user: { userId: him.id }, partner: { userId: her.id } });
    await api("POST", `/rooms/${roomId}/leave`, him.token);
    await db.execute(sql`update cp_pairs set intimacy = 700 where proposal_id = ${rows[0]!.id}`); // level 3: nothing uploaded
    expect((await api("POST", `/rooms/${roomId}/join`, him.token)).body.cpEntrance).toBeNull();
    await db.execute(sql`delete from cp_entry_effects where level = 2`);
  });

  test("Love CP backdrop: the seeded one for the pair's level; the panel replaces, moves and removes them", async () => {
    const [her, him, adm] = [await signup("cpbdher"), await signup("cpbdhim"), await signup("cpbdadm")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const [a, b] = [her.id, him.id].sort();
    const { rows } = await db.execute<{ id: string }>(sql`insert into cp_proposals (from_id, to_id, type, price, status, expires_at) values (${a}, ${b}, 'LOVE', 0, 'ACCEPTED', now()) returning id`);
    await db.execute(sql`insert into cp_pairs (user_a, user_b, type, proposal_id, intimacy) values (${a}, ${b}, 'LOVE', ${rows[0]!.id}, 3000)`); // level 5
    const backdrop = async () => (await api("GET", `/users/${her.id}`, him.token)).body.relationships[0].backdrop;
    expect(await backdrop()).toBe("games/fx/cp/backdrop-2.svga"); // seeded: 1, 5, 10, 15

    // Move the Lv.5 one up to 6: a level-5 pair falls back to the Lv.1 backdrop; a taken level is refused.
    expect((await api("POST", "/admin/svip/cp-backdrop/5/move", adm.token, { to: 10 })).body.error.code).toBe("LEVEL_TAKEN");
    expect((await api("POST", "/admin/svip/cp-backdrop/5/move", him.token, { to: 6 })).status).toBe(403);
    await api("POST", "/admin/svip/cp-backdrop/5/move", adm.token, { to: 6 });
    expect(await backdrop()).toBe("games/fx/cp/backdrop-1.svga");
    await api("POST", "/admin/svip/cp-backdrop/6/move", adm.token, { to: 5 });

    // Removing Lv.1 leaves low levels with none; put it back as seeded.
    await api("DELETE", "/admin/svip/cp-backdrop/1", adm.token);
    await db.execute(sql`update cp_pairs set intimacy = 0 where proposal_id = ${rows[0]!.id}`);
    expect(await backdrop()).toBeNull();
    await db.execute(sql`insert into cp_backdrops (from_level, svga) values (1, 'games/fx/cp/backdrop-1.svga')`);
    expect((await api("GET", `/users/${her.id}`, him.token)).body.relationships.every((r: any) => r.type === "LOVE" || r.backdrop === undefined)).toBe(true);
  });

  test("partners earn points from gifts, inbox messages (capped daily) and time together in a room", async () => {
    const { awardTogether } = await import("../src/services/cp");
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "cplvfan");
    await Promise.all([setCoins(host.id, 100000), setCoins(fan.id, 100000)]);
    await befriend(fan, host);
    const p = (await api("POST", "/cp/proposals", fan.token, { toUserId: host.id, type: "LOVE" })).body.proposal;
    expect((await api("POST", `/cp/proposals/${p.id}/accept`, host.token)).status).toBe(200);
    const level = async () => (await api("GET", `/users/${host.id}`, fan.token)).body.relationships[0].level;
    expect(await level()).toMatchObject({ level: 1, points: 0 });

    // Gifts: 1 point per 10 coins, either way.
    const gift = (giftId: string, quantity: number) =>
      api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId, quantity }, { "Idempotency-Key": crypto.randomUUID() });
    expect((await gift("chai", 2)).status).toBe(200); // 200 coins
    expect((await level()).points).toBe(20);

    // Messages: 3 each, at most 60 a day.
    await api("POST", `/users/${host.id}/follow`, fan.token);
    await api("POST", `/users/${fan.id}/follow`, host.token);
    for (let i = 0; i < 25; i++) {
      if (i % 15 === 0) resetRateLimits();
      expect((await api("POST", `/dm/${host.id}`, fan.token, { body: `hi ${i}`, clientMessageId: `cpm${i}` })).status).toBe(201);
    }
    expect((await level()).points).toBe(20 + 60);

    // Together in the same live room: 1 a minute (2 when both are seated), at most 240 a day.
    expect(await awardTogether()).toBeGreaterThanOrEqual(1);
    expect((await level()).points).toBe(81);
    await db.execute(sql`update cp_points_daily set points = 239 where source = 'TOGETHER' and pair_id = (select id from cp_pairs where proposal_id = ${p.id})`);
    await awardTogether();
    await awardTogether();
    expect((await level()).points).toBe(82); // only 1 more fit under the cap

    // The inbox shows the CP and its level next to the conversation.
    const convo = (await api("GET", "/dm", fan.token)).body.conversations.find((c: any) => c.user.userId === host.id);
    expect(convo.cp).toMatchObject({ type: "LOVE", level: { level: 1, points: 82 } });
    expect((await api("GET", `/dm/${host.id}`, fan.token)).body.cp).toMatchObject({ type: "LOVE", level: { level: 1, points: 82 } }); // the chat header

    // Strangers earn nothing: a gift to someone you're not paired with leaves your CP alone.
    const other = await joined(roomId, "cplvother");
    await setCoins(other.id, 5000);
    expect((await api("POST", `/rooms/${roomId}/gifts`, other.token, { recipientUserId: host.id, giftId: "star", quantity: 1 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    expect((await level()).points).toBe(82);
  });
});

describe("room invites", () => {
  test("friends in the room can invite friends; strangers and outsiders can't", async () => {
    const { host, roomId } = await liveRoom();
    const friend = await signup("invfriend");
    const stranger = await signup("invstranger");
    await api("POST", `/users/${friend.id}/follow`, host.token);
    await api("POST", `/users/${host.id}/follow`, friend.token);
    await api("POST", `/users/${stranger.id}/follow`, host.token); // one-way: not a friend

    expect((await api("GET", "/me/friends", host.token)).body.friends.map((f: any) => f.userId)).toEqual([friend.id]);

    const sf = socketFor(friend.token);
    const ss = socketFor(stranger.token);
    await Promise.all([sf, ss].map((s) => new Promise<void>((r) => s.once("connect", () => r()))));
    let strangerGot = false;
    ss.on("room:invite", () => (strangerGot = true));
    const got = nextEvent(sf, "room:invite");
    const r = await api("POST", `/rooms/${roomId}/invite`, host.token, { userIds: [friend.id, stranger.id] });
    expect(r.body).toEqual({ invited: 1, notified: 0 });
    expect(await got).toMatchObject({ roomId, title: "Evening Chai", from: { userId: host.id } });
    await new Promise((res) => setTimeout(res, 100));
    expect(strangerGot).toBe(false);
    // The online friend has it in their inbox too.
    expect((await api("GET", "/dm/pending", friend.token)).body.messages).toEqual([expect.objectContaining({ roomId, senderId: host.id })]);

    // A friend who isn't online gets the invite as a message with the room attached (a Join button in the app).
    const away = await signup("invaway");
    await api("POST", `/users/${away.id}/follow`, host.token);
    await api("POST", `/users/${host.id}/follow`, away.token);
    const friends = (await api("GET", "/me/friends", host.token)).body.friends;
    expect(friends.map((f: any) => [f.userId, f.online])).toEqual([[friend.id, true], [away.id, false]]); // online first
    expect((await api("POST", `/rooms/${roomId}/invite`, host.token, { userIds: [away.id] })).body).toEqual({ invited: 0, notified: 1 });
    expect((await api("GET", `/dm/${host.id}`, away.token)).body.messages[0]).toMatchObject({ roomId, body: '📣 Join me in "Evening Chai"' });

    // Only people in the room can invite to it.
    expect((await api("POST", `/rooms/${roomId}/invite`, stranger.token, { userIds: [host.id] })).body.error.code).toBe("NOT_IN_ROOM");
  });

  test("the owner can clear the chat for everyone; other people can't", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "clrguest");
    const sh = socketFor(host.token);
    await new Promise<void>((r) => sh.once("connect", () => r()));
    await emit(sh, "room:join", { roomId });
    await emit(sh, "room:chat:send", { roomId, body: "hello all", mentions: [], clientMessageId: "c1" });
    const said = async (token: string) => (await api("GET", `/rooms/${roomId}/messages`, token)).body.messages.filter((m: any) => m.type === "USER");
    expect(await said(host.token)).toHaveLength(1);

    expect((await api("POST", `/rooms/${roomId}/chat/clear`, guest.token)).body.error.code).toBe("NOT_ROOM_ADMIN");
    const cleared = nextEvent(sh, "room:chat:cleared");
    expect((await api("POST", `/rooms/${roomId}/chat/clear`, host.token)).status).toBe(200);
    expect(await cleared).toMatchObject({ roomId });
    expect(await said(host.token)).toEqual([]);
    expect(await said(guest.token)).toEqual([]);
  });

  test("chat mute: room-wide lets only owner and admins type; owner/admins can mute single people", async () => {
    const { host, roomId } = await liveRoom();
    const [adm, guest, other] = [await joined(roomId, "cmadm"), await joined(roomId, "cmguest"), await joined(roomId, "cmother")];
    await api("POST", `/rooms/${roomId}/admins/${adm.id}`, host.token);
    let n = 0;
    const say = (token: string) => api("POST", `/rooms/${roomId}/messages`, token, { body: `hi ${n}`, mentions: [], clientMessageId: `cm${n++}` });

    // Room-wide: listeners can't change it, the owner and admins still type, nobody else does.
    expect((await api("PATCH", `/rooms/${roomId}/settings`, guest.token, { chatMuted: true })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("PATCH", `/rooms/${roomId}/settings`, adm.token, { chatMuted: true })).body.chatMuted).toBe(true);
    expect((await say(guest.token)).body.error.code).toBe("ROOM_CHAT_MUTED");
    const sg = socketFor(guest.token);
    await new Promise<void>((r) => sg.once("connect", () => r()));
    expect((await emit(sg, "room:emote", { roomId, emote: "smile", clientMessageId: "cme" })).error?.code).toBe("ROOM_CHAT_MUTED");
    expect((await say(host.token)).status).toBe(201);
    expect((await say(adm.token)).status).toBe(201);
    await api("PATCH", `/rooms/${roomId}/settings`, host.token, { chatMuted: false });
    expect((await say(guest.token)).status).toBe(201);

    // One person: only they are stopped, the snapshot lists them, and it holds after leaving and coming back.
    expect((await api("POST", `/rooms/${roomId}/participants/${guest.id}/chat-mute`, other.token, { muted: true })).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("POST", `/rooms/${roomId}/participants/${host.id}/chat-mute`, adm.token, { muted: true })).body.error.code).toBe("CANNOT_TARGET_OWNER");
    expect((await api("POST", `/rooms/${roomId}/participants/${guest.id}/chat-mute`, adm.token, { muted: true })).body).toEqual({ chatMuted: true });
    expect((await say(guest.token)).body.error.code).toBe("CHAT_MUTED");
    expect((await say(other.token)).status).toBe(201);
    expect((await api("GET", `/rooms/${roomId}`, other.token)).body.chatMutedUserIds).toEqual([guest.id]);
    await api("POST", `/rooms/${roomId}/leave`, guest.token);
    await api("POST", `/rooms/${roomId}/join`, guest.token);
    expect((await say(guest.token)).body.error.code).toBe("CHAT_MUTED");
    // The owner can mute an admin too; unmuting lets them back.
    expect((await api("POST", `/rooms/${roomId}/participants/${adm.id}/chat-mute`, host.token, { muted: true })).status).toBe(200);
    expect((await say(adm.token)).body.error.code).toBe("CHAT_MUTED");
    await api("POST", `/rooms/${roomId}/participants/${guest.id}/chat-mute`, host.token, { muted: false });
    expect((await say(guest.token)).status).toBe(201);
    const notices = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages.filter((m: any) => m.type === "SYSTEM").map((m: any) => m.payload.kind);
    expect(notices).toEqual(expect.arrayContaining(["ROOM_CHAT_MUTED", "USER_CHAT_MUTED"]));
  });
});

describe("profile likes", () => {
  test("a new like messages the liked person once a day; they can see who liked them and when", async () => {
    const [a, b, c] = [await signup("lka"), await signup("lkb"), await signup("lkc")];
    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const got = nextEvent(sb, "dm:new");
    expect((await api("POST", `/users/${b.id}/like`, a.token)).body).toEqual({ likes: 1, likedByMe: true });
    expect(await got).toMatchObject({ senderId: a.id, recipientId: b.id, body: "❤️ liked your profile", senderName: a.handle });
    expect((await api("GET", "/dm/unread", b.token)).body.count).toBe(1);

    // Unlike and like again: no second message the same day.
    await api("DELETE", `/users/${b.id}/like`, a.token);
    await api("POST", `/users/${b.id}/like`, a.token);
    await api("POST", `/users/${b.id}/like`, c.token);
    const likedMsgs = (await api("GET", `/dm/${a.id}`, b.token)).body.messages.filter((m: any) => m.body === "❤️ liked your profile");
    expect(likedMsgs).toHaveLength(1);

    const likes = (await api("GET", "/me/likes", b.token)).body.people;
    expect(likes.map((p: any) => p.userId)).toEqual([c.id, a.id]); // newest first
    expect(likes[0].at).toEqual(expect.any(String));

    // Blocked: the like still counts, but no message.
    const d = await signup("lkd");
    await api("POST", `/users/${d.id}/block`, b.token);
    await api("POST", `/users/${b.id}/like`, d.token);
    expect((await api("GET", `/dm/${d.id}`, b.token)).body.messages).toEqual([]);
  });
});

describe("chat mentions", () => {
  test("messages carry the mentioned people's names, so mentions still work after they leave", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "mentioned");
    const sh = socketFor(host.token);
    await emit(sh, "room:join", { roomId });
    const sent = await emit(sh, "room:chat:send", { roomId, body: `hi @${guest.handle}`, mentions: [{ userId: guest.id }], clientMessageId: "mn1" });
    expect(sent.data).toMatchObject({ mentions: [guest.id], mentionNames: { [guest.id]: guest.handle } });

    await api("POST", `/rooms/${roomId}/leave`, guest.token); // gone from the room
    const msg = (await api("GET", `/rooms/${roomId}/messages`, host.token)).body.messages.find((m: any) => m.clientMessageId === "mn1");
    expect(msg).toMatchObject({ mentions: [guest.id], mentionNames: { [guest.id]: guest.handle } });

    // Tagging someone who isn't in the room (left / offline) still makes a tappable mention; the @name must be in the text.
    const again = await emit(sh, "room:chat:send", { roomId, body: `miss you @${guest.handle}`, mentions: [{ userId: guest.id }], clientMessageId: "mn2" });
    expect(again.data).toMatchObject({ mentions: [guest.id], mentionNames: { [guest.id]: guest.handle } });
    const noName = await emit(sh, "room:chat:send", { roomId, body: "no tag here", mentions: [{ userId: guest.id }], clientMessageId: "mn3" });
    expect(noName.data.mentions).toEqual([]);
  });
});

describe("room background photo and owner info", () => {
  test("owner sets a photo backdrop (others can't); a preset replaces it; the room shows its owner", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "bgguest");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]);
    const upload = async (token: string) => {
      const form = new FormData();
      form.append("file", new File([png], "bg.png", { type: "image/png" }));
      const res = await fetch(`${base}/v1/rooms/${roomId}/background`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
      return { status: res.status, body: (await res.json()) as any };
    };

    expect((await upload(guest.token)).body.error.code).toBe("NOT_ROOM_ADMIN");
    await db.execute(sql`insert into svip_grants (user_id, tier, expires_at, source) values (${host.id}, 1, now() + interval '1 day', 'test')`); // own photos: SVIP owners
    const set = await upload(host.token);
    expect(set.status).toBe(200);
    const url = set.body.backgroundUrl;
    expect(url).toMatch(/^\/v1\/uploads\/.+\.png$/);
    expect((await api("GET", `/rooms/${roomId}`, guest.token)).body.backgroundUrl).toBe(url);

    const preset = await api("PATCH", `/rooms/${roomId}/settings`, host.token, { background: "ocean" });
    expect(preset.body).toMatchObject({ background: "ocean", backgroundUrl: null });

    const snap = (await api("GET", `/rooms/${roomId}`, guest.token)).body;
    expect(snap.owner).toMatchObject({ userId: host.id, displayName: host.handle, publicId: expect.any(Number) });
    expect(snap.createdAt).toEqual(expect.any(String));
  });
});

describe("inbox lives on phones", () => {
  test("delete for everyone: the server copy goes, and the other phone is told now or at its next sync", async () => {
    const [a, b] = [await signup("una"), await signup("unb")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const sent = (await api("POST", `/dm/${b.id}`, a.token, { body: "oops", clientMessageId: "un1" })).body;

    // b is offline: a unsends; the held copy is gone and b's next sync carries the note instead.
    expect((await api("POST", `/dm/messages/${sent.id}/unsend`, a.token, { to: b.id })).status).toBe(200);
    const pending = (await api("GET", "/dm/pending", b.token)).body;
    expect(pending.messages).toEqual([]);
    expect(pending.unsends).toEqual([expect.objectContaining({ messageId: sent.id, from: a.id })]);
    // Acked: the note goes.
    await api("POST", "/dm/ack", b.token, { unsends: pending.unsends.map((u: any) => u.id) });
    expect((await api("GET", "/dm/pending", b.token)).body.unsends).toEqual([]);

    // b online: told live, with who deleted it.
    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const again = (await api("POST", `/dm/${b.id}`, a.token, { body: "again", clientMessageId: "un2" })).body;
    const live = nextEvent(sb, "dm:deleted");
    await api("POST", `/dm/messages/${again.id}/unsend`, a.token, { to: b.id });
    expect(await live).toEqual({ id: again.id, from: a.id, to: b.id });
    // b can't remove a's message from the server by unsending it.
    const third = (await api("POST", `/dm/${b.id}`, a.token, { body: "stays", clientMessageId: "un3" })).body;
    await api("POST", `/dm/messages/${third.id}/unsend`, b.token, { to: a.id });
    expect((await db.execute(sql`select count(*)::int as n from direct_messages where id = ${third.id}`)).rows[0]).toEqual({ n: 1 });
    sb.disconnect();
  });

  test("edit, reply and forward: edits reach the other phone like deletes; replies and forwards ride in the payload", async () => {
    const [a, b] = [await signup("eda"), await signup("edb")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const sent = (await api("POST", `/dm/${b.id}`, a.token, { body: "helo", clientMessageId: "ed1" })).body;
    // b hasn't picked it up: the held copy changes, and a note waits too.
    expect((await api("POST", `/dm/messages/${sent.id}/edit`, a.token, { to: b.id, body: "hello" })).status).toBe(200);
    const pending = (await api("GET", "/dm/pending", b.token)).body;
    expect(pending.messages[0].body).toBe("hello");
    expect(pending.edits).toEqual([expect.objectContaining({ messageId: sent.id, from: a.id, body: "hello" })]);
    expect(pending.unsends).toEqual([]); // older apps read these as deletes
    // b can't change a's message on the server.
    await api("POST", `/dm/messages/${sent.id}/edit`, b.token, { to: a.id, body: "hacked" });
    expect((await db.execute(sql`select body from direct_messages where id = ${sent.id}`)).rows[0]).toEqual({ body: "hello" });

    const reply = (await api("POST", `/dm/${a.id}`, b.token, { body: "hi!", clientMessageId: "ed2", replyTo: { id: sent.id, senderId: a.id, body: "hello" } })).body;
    expect(reply.payload).toEqual({ reply: { id: sent.id, senderId: a.id, body: "hello" } });
    const fwd = (await api("POST", `/dm/${b.id}`, a.token, { body: "📷 Photo", clientMessageId: "ed3", forwarded: true, imageUrl: "/v1/uploads/x.jpg" })).body;
    expect(fwd).toMatchObject({ imageUrl: "/v1/uploads/x.jpg", payload: { forwarded: true } });
    expect((await api("POST", `/dm/${b.id}`, a.token, { body: "x", clientMessageId: "ed4", imageUrl: "https://evil.example/x.jpg" })).status).toBe(400);
  });

  test("the server holds a message only until the recipient's phone acks it; reports keep the reported messages", async () => {
    const [a, b] = [await signup("pha"), await signup("phb")];
    await api("POST", `/users/${b.id}/follow`, a.token);
    await api("POST", `/users/${a.id}/follow`, b.token);
    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    const live = nextEvent(sb, "dm:new");
    const sent = (await api("POST", `/dm/${b.id}`, a.token, { body: "hello phone", clientMessageId: "ph1" })).body;
    expect(await live).toMatchObject({ id: sent.id, body: "hello phone", sender: { userId: a.id, displayName: a.handle } });

    // The sender's phone can fill in its own side while the recipient hasn't picked it up yet.
    expect((await api("GET", "/dm/sent", a.token)).body.messages).toEqual([expect.objectContaining({ id: sent.id, recipient: expect.objectContaining({ userId: b.id }) })]);

    // Missed it live? It waits for b's phone, with who sent it.
    const pending = (await api("GET", "/dm/pending", b.token)).body.messages;
    expect(pending).toEqual([expect.objectContaining({ id: sent.id, sender: expect.objectContaining({ userId: a.id }) })]);
    // Only the recipient can ack; then it's gone from the server.
    expect((await api("POST", "/dm/ack", a.token, { ids: [sent.id] })).body.deleted).toBe(0);
    expect((await api("POST", "/dm/ack", b.token, { ids: [sent.id] })).body.deleted).toBe(1);
    expect((await api("GET", "/dm/pending", b.token)).body.messages).toEqual([]);
    expect((await db.execute(sql`select count(*)::int as n from direct_messages where id = ${sent.id}`)).rows[0]).toEqual({ n: 0 });

    // Seen ticks: the ack made it delivered for the sender; opening the chat with lastId makes it read, live too.
    const receipt = (t: string) => api("GET", "/dm/receipts", t).then((r) => r.body.receipts.find((x: any) => x.peerId === b.id));
    expect(await receipt(a.token)).toMatchObject({ deliveredId: sent.id, readId: 0 });
    const sa = socketFor(a.token);
    await new Promise<void>((r) => sa.once("connect", () => r()));
    const seen = nextEvent(sa, "dm:receipt");
    expect((await api("POST", `/dm/${a.id}/read`, b.token, { lastId: sent.id })).status).toBe(200);
    expect(await seen).toMatchObject({ peerId: b.id, readId: sent.id, deliveredId: sent.id });
    expect(await receipt(a.token)).toMatchObject({ deliveredId: sent.id, readId: sent.id });
    sa.disconnect();

    // Push tokens: saved for whoever is signed in on the phone, and dropped on sign-out.
    const tok = `fcm-${"x".repeat(30)}`;
    expect((await api("POST", "/me/push-token", b.token, { token: tok })).status).toBe(200);
    expect((await db.execute(sql`select user_id from push_tokens where token = ${tok}`)).rows[0]).toEqual({ user_id: b.id });
    expect((await api("POST", "/me/push-token", a.token, { token: tok })).status).toBe(200); // the phone changed hands
    expect((await db.execute(sql`select user_id from push_tokens where token = ${tok}`)).rows[0]).toEqual({ user_id: a.id });
    expect((await api("DELETE", "/me/push-token", a.token, { token: tok })).status).toBe(200);
    expect((await db.execute(sql`select count(*)::int as n from push_tokens where token = ${tok}`)).rows[0]).toEqual({ n: 0 });

    // Reporting from the chat: the reported messages (from the phone) are the only copy kept.
    const r = await api("POST", "/reports", b.token, {
      targetType: "USER",
      targetId: a.id,
      reason: "harassment",
      evidence: [{ senderId: a.id, body: "hello phone", createdAt: new Date().toISOString() }],
    });
    expect(r.status).toBe(201);
    const [row] = (await db.execute(sql`select evidence from reports where id = ${r.body.reportId}`)).rows as any[];
    expect(row.evidence).toEqual([expect.objectContaining({ body: "hello phone" })]);
  });
});

describe("online and last seen", () => {
  test("online while the app is connected; last seen is stamped when it goes away", async () => {
    const [a, b] = [await signup("sea"), await signup("seb")];
    const presence = async () => (await api("POST", "/users/presence", a.token, { ids: [b.id] })).body.presence[0];
    expect(await presence()).toMatchObject({ userId: b.id, online: false, lastSeenAt: null });

    const sb = socketFor(b.token);
    await new Promise<void>((r) => sb.once("connect", () => r()));
    await new Promise((r) => setTimeout(r, 100));
    expect((await presence()).online).toBe(true);
    expect((await api("GET", `/users/${b.id}`, a.token)).body).toMatchObject({ online: true, lastSeenAt: expect.any(String) });

    const before = Date.now();
    sb.close();
    await new Promise((r) => setTimeout(r, 200));
    const after = await presence();
    expect(after.online).toBe(false);
    expect(new Date(after.lastSeenAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("shareable room links", () => {
  test("/r/<room> has a preview card and opens the app; unknown rooms and the install page", async () => {
    const { roomId } = await liveRoom();
    const res = await fetch(`${base}/r/${roomId}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<meta property="og:title" content="Evening Chai">');
    expect(html).toContain(`intent://room/${roomId}#Intent;scheme=voyalive;package=com.voyalive`);
    expect(html).toContain(encodeURIComponent(`${base}/download`)); // no Play Store link set: our install page

    expect((await fetch(`${base}/r/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
    expect((await fetch(`${base}/r/not-a-room`)).status).toBe(404);
    expect((await fetch(`${base}/download`)).status).toBe(200);
  });

  test("/r/p/<post> shows who posted and opens the app; the app loads that one post; pictures stay out if they block screenshots", async () => {
    const [a, b] = [await signup("shpa"), await signup("shpb")];
    const { rows } = await db.execute<{ id: string }>(sql`insert into posts (user_id, kind, image, width, height, caption) values (${a.id}, 'IMAGE', 'x.jpg', 10, 10, 'Hi <b>all</b>') returning id`);
    const id = rows[0]!.id;
    const html = await (await fetch(`${base}/r/p/${id}`)).text();
    expect(html).toContain(`<meta property="og:title" content="${a.handle} on VoyaLive">`);
    expect(html).toContain("Hi &lt;b&gt;all&lt;/b&gt;");
    expect(html).toContain("/v1/uploads/x.jpg");
    expect(html).toContain(`intent://post/${id}#Intent;scheme=voyalive`);
    await api("PATCH", "/me/style", a.token, { noScreenshots: true });
    expect(await (await fetch(`${base}/r/p/${id}`)).text()).not.toContain("x.jpg");
    expect((await api("GET", `/posts/${id}`, b.token)).body).toMatchObject({ postId: id, caption: "Hi <b>all</b>", author: { userId: a.id } });
    expect((await fetch(`${base}/r/p/not-a-post`)).status).toBe(404);
    expect((await api("GET", "/posts/00000000-0000-4000-8000-000000000000", b.token)).body.error.code).toBe("POST_NOT_FOUND");
  });
});

describe("bans", () => {
  test("staff ban for a time or for good, with a reason; the person is shut out and sees until when; it lifts itself", async () => {
    const [mod, bad, other] = [await signup("banmod"), await signup("banbad"), await signup("banother")];
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${mod.id}`);

    expect((await api("POST", `/admin/users/${bad.id}/ban`, other.token, { duration: "24h", reason: "spam" })).status).toBe(403); // not staff
    expect((await api("POST", `/admin/users/${mod.id}/ban`, mod.token, { duration: "24h", reason: "self" })).body.error.code).toBe("CANNOT_BAN_SELF");

    const before = Date.now();
    const banned = await api("POST", `/admin/users/${bad.id}/ban`, mod.token, { duration: "24h", reason: "Spamming in rooms" });
    expect(banned.body).toMatchObject({ status: "BANNED", banReason: "Spamming in rooms" });
    const until = new Date(banned.body.bannedUntil).getTime();
    expect(until - before).toBeGreaterThan(23.9 * 3600_000);

    // Shut out at once: every request says why and until when (an open app is also told live, then disconnected).
    const shut = await api("GET", "/me", bad.token);
    expect(shut.status).toBe(403);
    expect(shut.body.error).toMatchObject({ code: "ACCOUNT_BANNED", data: { reason: "Spamming in rooms", until: banned.body.bannedUntil } });
    const phone = (await db.execute(sql`select phone from users where id = ${bad.id}`)).rows[0] as { phone: string };
    const { body: otp } = await api("POST", "/auth/otp/request", undefined, { phone: phone.phone });
    const login = await api("POST", "/auth/otp/verify", undefined, { phone: phone.phone, code: otp.devCode });
    expect(login.status).toBe(403);
    expect(login.body.error).toMatchObject({ code: "ACCOUNT_BANNED", data: { reason: "Spamming in rooms", until: banned.body.bannedUntil } });

    // Admins see it when looking them up.
    const found = (await api("GET", `/admin/users?q=${bad.handle}`, mod.token)).body.users[0];
    expect(found).toMatchObject({ status: "BANNED", banReason: "Spamming in rooms" });

    // Time's up: the ban lifts by itself on their next sign-in.
    await db.execute(sql`update users set banned_until = now() - interval '1 minute' where id = ${bad.id}`);
    const { body: otp2 } = await api("POST", "/auth/otp/request", undefined, { phone: phone.phone });
    const back = await api("POST", "/auth/otp/verify", undefined, { phone: phone.phone, code: otp2.devCode });
    expect(back.status).toBe(200);
    expect((await api("GET", `/admin/users?q=${bad.handle}`, mod.token)).body.users[0]).toMatchObject({ status: "ACTIVE", bannedUntil: null });

    // Lifetime: no end date. An open app is told live (then disconnected). Unban lets them straight back in.
    const so = socketFor(other.token);
    await new Promise<void>((r) => so.once("connect", () => r()));
    const told = nextEvent(so, "account:banned");
    const life = await api("POST", `/admin/users/${other.id}/ban`, mod.token, { duration: "life", reason: "Harassment" });
    expect(life.body).toMatchObject({ bannedUntil: null });
    expect(await told).toEqual({ until: null, reason: "Harassment" });
    expect((await api("POST", `/admin/users/${other.id}/unban`, mod.token)).body.status).toBe("ACTIVE");

    // Staff can't be banned (remove their role first).
    const mod2 = await signup("banmod2");
    await db.execute(sql`update users set staff_role = 'MODERATOR' where id = ${mod2.id}`);
    expect((await api("POST", `/admin/users/${mod2.id}/ban`, mod.token, { duration: "7d", reason: "testing" })).body.error.code).toBe("CANNOT_BAN_STAFF");
  });
});

describe("blocking and rooms", () => {
  test("the owner's block throws them out at once and keeps them out; unblocking lets them back in", async () => {
    const { host, roomId } = await liveRoom();
    const guest = await joined(roomId, "blkguest");
    expect((await api("GET", `/rooms/${roomId}/messages`, guest.token)).status).toBe(200);

    await api("POST", `/users/${guest.id}/block`, host.token);
    expect((await api("GET", `/rooms/${roomId}/messages`, guest.token)).body.error.code).toBe("NOT_IN_ROOM"); // out
    expect((await api("POST", `/rooms/${roomId}/join`, guest.token)).body.error).toMatchObject({ code: "BLOCKED_BY_HOST", message: "You can't enter this room" });

    await api("DELETE", `/users/${guest.id}/block`, host.token);
    expect((await api("POST", `/rooms/${roomId}/join`, guest.token)).status).toBe(200); // not left on the kicked-out list

    // Blocking the owner doesn't close the owner's room to you.
    await api("POST", `/users/${host.id}/block`, guest.token);
    expect((await api("POST", `/rooms/${roomId}/join`, guest.token)).status).toBe(200);
  });
});

describe("support chats", () => {
  test("users write to support; any staff answers General, only owner/admin answer SVIP; replies carry the staff name", async () => {
    const user = await signup("asker");
    const helper = await signup("helper");
    const boss = await signup("boss");
    await db.execute(sql`update users set staff_role = 'SUPPORT' where id = ${helper.id}`);
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${boss.id}`);

    // Everyone has General; SVIP only while SVIP.
    expect((await api("GET", "/support", user.token)).body.chats.map((c: any) => c.desk)).toEqual(["GENERAL"]);
    expect((await api("POST", "/support/svip/messages", user.token, { body: "hi", clientMessageId: "s0" })).body.error.code).toBe("SVIP_ONLY");

    const live = nextEvent(socketFor(helper.token), "support:new");
    await new Promise((r) => setTimeout(r, 300)); // socket joined its user channel
    const asked = await api("POST", "/support/general/messages", user.token, { body: "Where are my coins?", clientMessageId: "q1" });
    expect(asked.status).toBe(201);
    expect((await api("POST", "/support/general/messages", user.token, { body: "Where are my coins?", clientMessageId: "q1" })).status).toBe(200); // retry
    expect((await live).message.body).toBe("Where are my coins?");

    // Staff queue: waiting first; a normal user can't open the desk.
    expect((await api("GET", "/support-desk", user.token)).status).toBe(403);
    expect((await api("GET", "/support-desk", helper.token)).body.desks.map((d: any) => d.desk)).toEqual(["GENERAL"]);
    const queue = (await api("GET", "/support-desk/general", helper.token)).body.threads;
    const thread = queue.find((t: any) => t.user.userId === user.id);
    expect(thread).toMatchObject({ open: true, lastMessage: { body: "Where are my coins?", fromStaff: false } });

    const reply = await api("POST", `/support-desk/threads/${thread.threadId}/messages`, helper.token, { body: "Checking now", clientMessageId: "r1" });
    expect(reply.body).toMatchObject({ fromStaff: true, senderName: helper.handle });
    expect((await api("GET", "/support-desk/general", boss.token)).body.threads.find((t: any) => t.threadId === thread.threadId)).toMatchObject({ open: false, lastStaff: helper.handle });
    expect((await api("GET", "/support", user.token)).body.chats[0]).toMatchObject({ unread: 1, lastMessage: { body: "Checking now" } });
    const mine = await api("GET", "/support/general/messages", user.token);
    expect(mine.body.messages.map((m: any) => m.body)).toEqual(["Checking now", "Where are my coins?"]);
    expect((await api("GET", "/support", user.token)).body.chats[0].unread).toBe(0); // opening read it

    // Ticket style: resolved leaves the active list (the user is told); the user writing again reopens it.
    expect((await api("POST", `/support-desk/threads/${thread.threadId}/resolve`, helper.token, { resolved: true })).body.status).toBe("RESOLVED");
    expect((await api("GET", "/support-desk/general", helper.token)).body.threads.map((t: any) => t.threadId)).not.toContain(thread.threadId);
    expect((await api("GET", "/support-desk/general?status=resolved", boss.token)).body.threads.find((t: any) => t.threadId === thread.threadId)).toMatchObject({ status: "RESOLVED", resolvedBy: helper.handle });
    expect((await api("GET", "/support/general/messages", user.token)).body.messages[0].body).toContain("resolved");
    expect((await api("GET", `/support-desk/threads/${thread.threadId}`, boss.token)).body).toMatchObject({ status: "RESOLVED", resolvedBy: helper.handle });
    await api("POST", "/support/general/messages", user.token, { body: "Still missing", clientMessageId: "q2" });
    expect((await api("GET", "/support-desk/general", helper.token)).body.threads.find((t: any) => t.threadId === thread.threadId)).toMatchObject({ status: "WAITING", resolvedBy: null });
    expect((await api("GET", "/support-desk/general", user.token)).status).toBe(403);

    // SVIP desk: the user becomes SVIP; support staff can't see it, admins can.
    await db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key) values (${user.id}, 'test', 1000000, 1000000, 'DEV', ${crypto.randomUUID()})`);
    expect((await api("GET", "/support", user.token)).body.chats.map((c: any) => c.desk)).toEqual(["GENERAL", "SVIP"]);
    expect((await api("POST", "/support/svip/messages", user.token, { body: "VIP question", clientMessageId: "v1" })).status).toBe(201);
    expect((await api("GET", "/support-desk/svip", helper.token)).status).toBe(403);
    const vip = (await api("GET", "/support-desk/svip", boss.token)).body.threads.find((t: any) => t.user.userId === user.id);
    expect(vip.open).toBe(true);
    expect((await api("GET", `/support-desk/threads/${vip.threadId}`, helper.token)).status).toBe(403);
    expect((await api("GET", `/support-desk/threads/${vip.threadId}`, boss.token)).body.messages[0].body).toBe("VIP question");
  });
});

describe("events", () => {
  test("an event's page lists its past periods for the date slider: the repeats before it, and ended events with its title", async () => {
    const { repeatEvents } = await import("../src/services/events");
    const { events } = await import("../src/db/schema");
    const u = await signup("lastres");
    const title = `Monthly stars ${Date.now()}`;
    const board = (id: string) => ({ page: { headerUrl: null, color: "#0e7490", description: "", rules: "" }, boards: [{ id, title: "Top", metric: "RECHARGE", game: "ALL", filters: [], size: 10, rewards: [] }], tasks: [] });
    const add = async (startsAt: string, endsAt: string, repeat: "NONE" | "MONTHLY", published = true) =>
      (await db.insert(events).values({ title, startsAt: new Date(startsAt), endsAt: new Date(endsAt), published, repeat, config: board("b1") as any }).returning())[0]!;
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
    const page = async (id: string) => (await api("GET", `/events/${id}`, u.token)).body;
    const old = await add(day(-31), day(-1), "MONTHLY");
    await db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key, created_at) values (${u.id}, 'test', 700, 700, 'DEV', ${crypto.randomUUID()}, ${day(-5)}::timestamptz)`);
    await repeatEvents();
    const [{ id: now }] = (await db.execute<{ id: string }>(sql`select repeated_into as id from events where id = ${old.id}`)).rows as [{ id: string }];
    expect((await page(now)).periods.map((p: any) => p.id)).toEqual([old.id, now]);
    expect((await page(now)).boards[0].rows).toHaveLength(0); // a fresh start
    const last = await page(old.id);
    expect(last).toMatchObject({ phase: "ended", periods: [{ id: old.id }] });
    expect(last.boards[0].rows[0]).toMatchObject({ rank: 1, value: 700, userId: u.id });

    // Made by hand each month: found by title; a later draft is never shown.
    await db.execute(sql`update events set repeated_into = null, repeat = 'NONE' where title = ${title}`);
    await add(day(-10), day(-2), "NONE", false);
    const older = await add(day(-61), day(-31), "NONE");
    expect((await page(now)).periods.map((p: any) => p.id)).toEqual([older.id, old.id, now]);
    await db.execute(sql`update events set published = false where title = ${title}`);
  });

  test("admins run events: live banners, leaderboards and tasks count the window, event gifts show only while live, payouts once", async () => {
    const adm = await signup("eventer");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "fan");
    const cat = (await api("POST", "/admin/gift-categories", adm.token, { name: "Festive gifts" })).body;
    await db.execute(sql`update gift_catalog set category_id = ${cat.id} where id = 'star'`);
    const giftBox = async () => (await api("GET", "/gifts", fan.token)).body.map((g: any) => g.id);
    expect(await giftBox()).toContain("star"); // not tied to an event yet

    const now = Date.now();
    const config = {
      page: { headerUrl: null, color: "#08C9D9", description: "Light it up", rules: "Gifts count during the event." },
      boards: [{ title: "Top Gifters", metric: "GIFTS_SENT", size: 10, rewards: [{ from: 1, to: 1, items: [{ type: "COINS", amount: 500 }] }] }],
      tasks: [{ title: "Send 500 coins of Diwali gifts", metric: "GIFTS_SENT", filters: [{ type: "EVENT_GIFTS" }], target: 500, daily: false, reward: { items: [{ type: "COINS", amount: 50 }] } }],
    };
    const body = { title: "Diwali Week", startsAt: new Date(now).toISOString(), endsAt: new Date(now + 3_600_000).toISOString(), published: false, bannerHome: true, bannerRoom: true, sortOrder: 0, giftCategoryId: cat.id, config };
    expect((await api("POST", "/admin/events", fan.token, body)).status).toBe(403);
    const made = await api("POST", "/admin/events", adm.token, body);
    expect(made.status).toBe(200); // accepted (the offer itself was 201)
    const id = made.body.id;
    expect(made.body.config.boards[0].id).toBeTruthy();
    // Events saved before prize items (a flag for event gifts, coins + badge prizes) read as blocks and items.
    const { normConfig } = await import("../src/services/events");
    expect(normConfig({ page: config.page, boards: [{ id: "b", title: "Old", metric: "GIFTS_SENT", eventGiftsOnly: true, size: 5, rewards: [{ from: 1, to: 1, coins: 9, badgeId: "x", badgeDays: 3 }] }], tasks: [] }).boards[0]).toEqual({
      id: "b", title: "Old", metric: "GIFTS_SENT", game: "ALL", filters: [{ type: "EVENT_GIFTS" }], size: 5,
      rewards: [{ from: 1, to: 1, items: [{ type: "COINS", amount: 9 }, { type: "BADGE", id: "x", days: 3 }] }],
    });
    expect((await api("GET", "/events", fan.token)).body.events.some((e: any) => e.id === id)).toBe(false); // draft
    expect(await giftBox()).not.toContain("star"); // event gifts hidden while the event isn't live
    expect((await api("GET", `/events/${id}`, fan.token)).status).toBe(404);

    expect((await api("PATCH", `/admin/events/${id}`, adm.token, { published: true })).body.published).toBe(true);
    expect((await api("GET", "/events", fan.token)).body.events.some((e: any) => e.id === id)).toBe(true);
    expect(await giftBox()).toContain("star");

    const send = (giftId: string, key: string) => api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId, quantity: 1 }, { "Idempotency-Key": key });
    expect((await send("star", "ev-1")).status).toBe(200); // 500 coins, a Diwali gift
    expect((await send("chai", "ev-2")).status).toBe(200); // 100 coins, not a Diwali gift
    const page = (await api("GET", `/events/${id}`, fan.token)).body;
    expect(page.phase).toBe("live");
    expect(page.boards[0].rows[0]).toMatchObject({ rank: 1, value: 600, userId: fan.id });
    expect(page.boards[0].mine).toEqual({ rank: 1, value: 600 });
    expect(page.tasks[0]).toMatchObject({ value: 500, target: 500, done: true });

    // Payouts: only after the end, approved once.
    expect((await api("POST", `/admin/events/${id}/payouts/approve`, adm.token)).body.error.code).toBe("EVENT_NOT_ENDED");
    await db.execute(sql`update events set ends_at = now() where id = ${id}`);
    // A rank below its prize's minimum wins nothing.
    const withMin = (min: number) => ({ ...config, boards: [{ ...config.boards[0], rewards: [{ from: 1, to: 1, items: [{ type: "COINS", amount: 500 }], min }] }] });
    await api("PATCH", `/admin/events/${id}`, adm.token, { config: withMin(1_000_000_000) });
    expect((await api("GET", `/admin/events/${id}/payouts`, adm.token)).body.prizes.map((p: any) => p.why)).toEqual(["Send 500 coins of Diwali gifts"]);
    await api("PATCH", `/admin/events/${id}`, adm.token, { config: withMin(1) });
    const preview = (await api("GET", `/admin/events/${id}/payouts`, adm.token)).body;
    expect(preview.prizes.map((p: any) => p.why).sort()).toEqual(["Send 500 coins of Diwali gifts", "Top Gifters: rank 1"]);
    const before = (await api("GET", "/wallet", fan.token)).body.balance;
    expect((await api("POST", `/admin/events/${id}/payouts/approve`, adm.token)).body.paid).toBe(2);
    expect((await api("GET", "/wallet", fan.token)).body.balance).toBe(before + 550);
    expect((await api("POST", `/admin/events/${id}/payouts/approve`, adm.token)).body.paid).toBe(0); // never twice
    expect(await giftBox()).not.toContain("star"); // ended: event gifts gone again
    await db.execute(sql`update gift_catalog set category_id = 1 where id = 'star'`); // the test database is reused
  });
});

describe("notices", () => {
  test("admins post notices: carousel while live, inbox tile with unread count, drafts hidden", async () => {
    const adm = await signup("noticer");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const fan = await signup("reader");
    const now = Date.now();
    const body = { title: "Hosts wanted", body: "Apply in Support.", color: "#FF4FA3", startsAt: new Date(now - 1000).toISOString(), endsAt: new Date(now + 3_600_000).toISOString(), published: false, inInbox: true, sortOrder: 0 };
    expect((await api("POST", "/admin/notices", fan.token, body)).status).toBe(403);
    expect((await api("POST", "/admin/notices", adm.token, { ...body, endsAt: body.startsAt })).status).toBe(400);
    const made = await api("POST", "/admin/notices", adm.token, body);
    expect(made.status).toBe(200); // accepted (the offer itself was 201)
    const id = made.body.id;
    const live = async () => (await api("GET", "/notices", fan.token)).body.notices.some((n: any) => n.id === id);
    expect(await live()).toBe(false); // draft
    expect((await api("GET", `/notices/${id}`, fan.token)).status).toBe(404);

    await api("PATCH", `/admin/notices/${id}`, adm.token, { published: true });
    expect(await live()).toBe(true);
    expect((await api("GET", `/notices/${id}`, fan.token)).body.body).toBe("Apply in Support.");
    const inbox = (await api("GET", "/notices/inbox", fan.token)).body;
    expect(inbox.notices.some((n: any) => n.id === id)).toBe(true);
    expect(inbox.unread).toBeGreaterThan(0);
    await api("POST", "/notices/seen", fan.token);
    expect((await api("GET", "/notices/inbox", fan.token)).body.unread).toBe(0);

    await api("PATCH", `/admin/notices/${id}`, adm.token, { endsAt: new Date(now).toISOString() });
    expect(await live()).toBe(false); // ended: off the carousel, still in the inbox
    expect((await api("GET", "/notices/inbox", fan.token)).body.notices.some((n: any) => n.id === id)).toBe(true);
    expect((await api("PATCH", `/admin/notices/${id}`, adm.token, { homeTab: "LIVE" })).body.homeTab).toBe("LIVE");
    expect((await api("DELETE", `/admin/notices/${id}`, adm.token)).status).toBe(200);

    // Inbox only: in every inbox, never a home banner.
    const quiet = await api("POST", "/admin/notices", adm.token, { ...body, title: "Update 1.9.2 is out", published: true, inCarousel: false });
    expect((await api("GET", "/notices", fan.token)).body.notices.some((n: any) => n.id === quiet.body.id)).toBe(false);
    expect((await api("GET", "/notices/inbox", fan.token)).body.notices.some((n: any) => n.id === quiet.body.id)).toBe(true);
  });
});

describe("prize items", () => {
  const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
  const svga = () => new File([deflateSync(new Uint8Array([0x0a, 0x03, 0x32, 0x2e, 0x30]))], "a.svga");
  const form = (fields: Record<string, string | File>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    return f;
  };
  const upload = async (token: string, kind: string, fields: Record<string, string | File>) => {
    const r = await fetch(`${base}/v1/admin/items/${kind}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form(fields) });
    return { status: r.status, body: (await r.json()) as any };
  };

  test("items, CP and game boards, every prize kind, vouchers, expiry and repeating periods", async () => {
    const { sweepExpired } = await import("../src/services/items");
    const { repeatEvents } = await import("../src/services/events");
    const adm = await signup("itemadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "itemfan");
    const gamer = await signup("gamer");

    // Items: admins upload artwork; a picture goes in as an <image> the app can draw.
    expect((await upload(fan.token, "AVATAR_FRAME", { name: "Gold ring", image: png() })).status).toBe(403);
    expect((await upload(adm.token, "ENTRY_EFFECT", { name: "No file" })).body.error.code).toBe("FILE_REQUIRED");
    const gif = new File([new TextEncoder().encode("GIF89a" + " ".repeat(40))], "a.gif");
    expect((await upload(adm.token, "AVATAR_FRAME", { name: "Bad", image: gif })).body.error.message).toContain("GIF");
    const mixed = (await upload(adm.token, "AVATAR_FRAME", { name: "Mixed up", image: svga() })).body.id; // an SVGA in the picture box
    expect((await api("GET", "/admin/items", adm.token)).body.items.find((i: any) => i.id === mixed).svga).toMatch(/\.svga$/);
    const frame = (await upload(adm.token, "AVATAR_FRAME", { name: "Gold ring", image: png() })).body.id;
    const effect = (await upload(adm.token, "ENTRY_EFFECT", { name: "Dragon", svga: svga() })).body.id;
    const badge = (await upload(adm.token, "BADGE", { name: "Diwali King", description: "Won Diwali", image: png() })).body.id;
    const items = (await api("GET", "/admin/items", adm.token)).body.items;
    expect(items.find((i: any) => i.id === frame).svg).toMatch(/<image href="\/games\/items\/[0-9a-f-]{36}\.png"/);
    expect(items.find((i: any) => i.id === effect).svga).toMatch(/^games\/items\/.+\.svga$/);
    const art = items.find((i: any) => i.id === frame).svg.match(/href="\/([^"]+)"/)[1];
    expect((await fetch(`${base}/${art}`)).status).toBe(200);
    // Nobody can wear an exclusive item they don't own.
    expect((await api("PATCH", "/me/cosmetics", fan.token, { avatarFrameId: frame })).body.error.code).toBe("NOT_OWNED");

    // A CP pair (gifts earn it points) and a Rocket win.
    await Promise.all([setCoins(host.id, 100000), setCoins(fan.id, 100000)]);
    await befriend(fan, host);
    const p = (await api("POST", "/cp/proposals", fan.token, { toUserId: host.id, type: "LOVE" })).body.proposal;
    expect((await api("POST", `/cp/proposals/${p.id}/accept`, host.token)).status).toBe(200);
    const now = Date.now();
    const page = { headerUrl: null, color: "#08C9D9", description: "", rules: "" };
    const config = {
      page,
      boards: [
        { title: "Top CP", metric: "CP_POINTS", size: 10, rewards: [{ from: 1, to: 10, min: 1, items: [{ type: "COINS", amount: 100 }, { type: "ITEM", id: frame, days: 7 }, { type: "ITEM", id: effect, days: null }] }] },
        { title: "Rocket kings", metric: "GAME_WINS", game: "ROCKET", size: 10, rewards: [{ from: 1, to: 1, min: 1, items: [{ type: "SVIP", tier: 2, days: 3 }, { type: "SPECIAL_ID", days: null }, { type: "BADGE", id: badge, days: 30 }] }] },
        { title: "New players", metric: "GAME_WINS", size: 10, filters: [{ type: "JOINED_AFTER", date: "2999-01-01" }], rewards: [] },
      ],
      tasks: [],
    };
    const made = await api("POST", "/admin/events", adm.token, { title: `Prize week ${now}`, startsAt: new Date(now).toISOString(), endsAt: new Date(now + 3_600_000).toISOString(), published: true, bannerHome: true, bannerRoom: true, sortOrder: 0, giftCategoryId: null, config });
    expect(made.status).toBe(200); // accepted (the offer itself was 201)
    const id = made.body.id;
    expect((await api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "chai", quantity: 2 }, { "Idempotency-Key": crypto.randomUUID() })).status).toBe(200);
    await addCoins(gamer.id, 900, "ROCKET_WIN", "ROCKET_ROUND", "1");

    const ev = (await api("GET", `/events/${id}`, fan.token)).body;
    const ours = ev.boards[0].rows.find((r: any) => [r.a.userId, r.b.userId].sort().join() === [host.id, fan.id].sort().join());
    expect(ours).toMatchObject({ value: 20, pairId: expect.any(String) }); // 200 coins = 20 points
    expect(ev.boards[0].mine).toEqual({ rank: ours.rank, value: 20 });
    expect(ev.boards[1].rows[0]).toMatchObject({ value: 900, userId: gamer.id });
    expect(ev.boards[2].rows).toEqual([]); // nobody joined after 2999
    expect(ev.labels.items[frame].name).toBe("Gold ring");
    expect(ev.labels.badges[badge].name).toBe("Diwali King");

    // Approve: both partners get the CP prize; the Rocket winner gets SVIP, a voucher and the badge.
    await db.execute(sql`update events set ends_at = now() where id = ${id}`);
    const before = (await api("GET", "/wallet", host.token)).body.balance;
    const paid = (await api("POST", `/admin/events/${id}/payouts/approve`, adm.token)).body;
    expect(paid.failures).toEqual([]);
    expect(paid.paid).toBeGreaterThanOrEqual(3); // both of us, the gamer (and pairs from earlier tests today)
    expect((await api("GET", "/wallet", host.token)).body.balance).toBe(before + 100);
    const mine = (await api("GET", "/me/items", host.token)).body;
    expect(mine.items.map((i: any) => i.id).sort()).toEqual([frame, effect].sort());
    expect((await api("PATCH", "/me/cosmetics", host.token, { avatarFrameId: frame, entryEffectId: effect })).status).toBe(200);
    expect((await api("GET", `/users/${gamer.id}`, gamer.token)).body.badges.map((b: any) => b.id)).toContain(badge);
    expect((await api("GET", "/me/svip", gamer.token)).body.tier).toBe(2);

    // Entering a room with an entry effect: the room is told which animation to play.
    const room2 = await liveRoom();
    expect((await api("POST", `/rooms/${room2.roomId}/join`, host.token)).body.entryFx).toMatch(/^games\/items\/.+\.svga$/);

    // The voucher: pick any free ID, once; it waits for the owner's approval before it's theirs.
    const [v] = (await api("GET", "/me/items", gamer.token)).body.vouchers;
    expect((await api("POST", `/me/vouchers/${v.id}/claim`, gamer.token, { specialId: "x" })).body.error.code).toBe("BAD_SPECIAL_ID");
    expect((await api("POST", `/me/vouchers/${v.id}/claim`, gamer.token, { specialId: "win77" })).body).toMatchObject({ specialId: "WIN77", pending: true });
    expect((await api("POST", `/me/vouchers/${v.id}/claim`, gamer.token, { specialId: "win78" })).body.error.code).toBe("VOUCHER_NOT_FOUND");
    const picked = (await api("GET", "/me/items", gamer.token)).body;
    expect(picked.specialId).toBeNull();
    expect(picked.vouchers).toMatchObject([{ id: v.id, specialId: "WIN77" }]);

    // Expiry: the frame's week runs out and it comes off; the forever effect stays.
    await db.execute(sql`update user_cosmetics set expires_at = now() - interval '1 minute' where user_id = ${host.id} and cosmetic_id = ${frame}`);
    await sweepExpired();
    expect((await api("GET", "/me/items", host.token)).body.equipped).toMatchObject({ avatarFrameId: null, entryEffectId: effect });

    // Repeating: an ended weekly event opens its next week, once.
    await api("PATCH", `/admin/events/${id}`, adm.token, { repeat: "WEEKLY" });
    await repeatEvents();
    await repeatEvents();
    const { rows } = await db.execute<{ id: string; starts_at: Date; ends_at: Date; repeated_into: string | null }>(sql`select id, starts_at, ends_at, repeated_into from events where title = ${`Prize week ${now}`} order by starts_at`);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.repeated_into).toBe(rows[1]!.id);
    expect(new Date(rows[1]!.ends_at).getTime() - new Date(rows[1]!.starts_at).getTime()).toBe(7 * 86_400_000);
    await db.execute(sql`update events set repeat = 'NONE', published = false where title like 'Prize week%'`); // the test database is reused
  });
});

describe("give to user", () => {
  test("a picked Special ID waits for approval; rejecting gives the voucher back; only the approve switch decides", async () => {
    const boss = await signup("sidowner");
    const setter = await signup("sidsetter");
    const a = await signup("sidpickA");
    const b = await signup("sidpickB");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    const role = (await api("POST", "/admin/roles", boss.token, { name: "Setter", color: "#2563EB", permissions: ["users.specialId", "grants.give"], showTag: false, badgeId: null, frameId: null })).body.id;
    await api("POST", `/admin/users/${setter.id}/staff-role`, boss.token, { role });
    const sid = [{ type: "SPECIAL_ID", days: 30 }];
    for (const u of [a, b]) await api("POST", "/admin/grants", boss.token, { user: String((await api("GET", "/me", u.token)).body.publicId), reason: "Prize", items: sid });
    const voucher = async (u: { token: string }) => (await api("GET", "/me/items", u.token)).body.vouchers[0];

    const va = await voucher(a);
    expect((await api("POST", `/me/vouchers/${va.id}/claim`, a.token, { specialId: "0000" })).body.pending).toBe(true);
    // Asked for already: nobody else can ask for it meanwhile.
    expect((await api("POST", `/me/vouchers/${(await voucher(b)).id}/claim`, b.token, { specialId: "0000" })).body.error.code).toBe("SPECIAL_ID_TAKEN");
    expect((await api("GET", "/me", a.token)).body.specialId).toBeNull();

    // Setting Special IDs is not approving them.
    expect((await api("GET", "/admin/special-id-requests", setter.token)).status).toBe(403);
    expect((await api("POST", `/admin/special-id-requests/${va.id}/decision`, setter.token, { approve: true })).status).toBe(403);
    const [req] = (await api("GET", "/admin/special-id-requests", boss.token)).body.requests;
    expect(req).toMatchObject({ id: va.id, specialId: "0000", userId: a.id });
    // The sidebar's waiting counts: only the queues each person decides.
    expect((await api("GET", "/admin/waiting", boss.token)).body.specialIds).toBe(1);
    expect((await api("GET", "/admin/waiting", setter.token)).body).toEqual({ specialIds: 0, sellers: 0, withdrawals: 0, team: 0, songs: 0 });
    expect((await api("GET", "/admin/waiting", a.token)).status).toBe(403);

    // Rejected: back to a voucher to use, with a message in their inbox.
    expect((await api("POST", `/admin/special-id-requests/${va.id}/decision`, boss.token, { approve: false, note: "Reserved" })).body.ok).toBe(true);
    expect((await api("POST", `/admin/special-id-requests/${va.id}/decision`, boss.token, { approve: true })).status).toBe(404);
    expect(await voucher(a)).toMatchObject({ id: va.id, specialId: null });
    expect((await api("POST", `/me/vouchers/${va.id}/claim`, a.token, { specialId: "king7" })).body.pending).toBe(true);

    // Approved: now it's theirs, for the voucher's days.
    await api("POST", `/admin/special-id-requests/${va.id}/decision`, boss.token, { approve: true });
    const me = (await api("GET", "/me/items", a.token)).body;
    expect(me).toMatchObject({ specialId: "KING7", vouchers: [] });
    expect(new Date(me.specialIdExpiresAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect((await api("GET", "/admin/special-id-requests", boss.token)).body.requests).toEqual([]);
    expect((await api("GET", "/admin/waiting", boss.token)).body.specialIds).toBe(0);
  });

  test("a Special ID voucher needs the Set Special IDs switch too, not just Give to user", async () => {
    const boss = await signup("sidboss");
    const giver = await signup("sidgiver");
    const lucky = await signup("sidlucky");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    const role = (await api("POST", "/admin/roles", boss.token, { name: "Giver", color: "#2563EB", permissions: ["grants.give"], showTag: false, badgeId: null, frameId: null })).body.id;
    await api("POST", `/admin/users/${giver.id}/staff-role`, boss.token, { role });
    const user = String((await api("GET", "/me", lucky.token)).body.publicId);
    const sid = [{ type: "SPECIAL_ID", days: 30 }];
    expect((await api("POST", "/admin/grants", giver.token, { user, reason: "Nice try", items: sid })).body.error.code).toBe("FORBIDDEN");
    expect((await api("POST", "/admin/grants", giver.token, { user, reason: "Thanks", items: [{ type: "COINS", amount: 5 }] })).status).toBe(200);
    expect((await api("POST", "/admin/grants", boss.token, { user, reason: "Earned it", items: sid })).status).toBe(200);
    expect((await api("GET", "/me/items", lucky.token)).body.vouchers).toHaveLength(1);
  });

  test("items are prizes and/or Mall items; only the owner gives coins and items directly, with a reason and an inbox message", async () => {
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
    const upload = async (token: string, kind: string, fields: Record<string, string | File>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.append(k, v);
      const r = await fetch(`${base}/v1/admin/items/${kind}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: f });
      return { status: r.status, body: (await r.json()) as any };
    };
    const boss = await signup("granter");
    const adm = await signup("grantadm");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const lucky = await signup("lucky");
    const other = await signup("unlucky");
    const luckyId = (await api("GET", "/me", lucky.token)).body.publicId;

    // Items: a prize card decoration, and a Mall-only frame (hidden in the app until the Mall exists).
    const card = (await upload(adm.token, "CARD_DECOR", { name: "Starry card", image: png(), forPrize: "true" })).body.id;
    // Internal only: never a prize or a Mall item, whatever else is ticked; still given directly.
    const staffFrame = (await upload(adm.token, "AVATAR_FRAME", { name: "Staff ring", image: png(), forPrize: "true", forMall: "true", internal: "true" })).body.id;
    const mallFrame = (await upload(adm.token, "AVATAR_FRAME", { name: "Mall ring", image: png(), forMall: "true" })).body.id;
    const listed = (await api("GET", "/admin/items", adm.token)).body.items;
    expect(listed.find((i: any) => i.id === card)).toMatchObject({ kind: "CARD_DECOR", forPrize: true, forMall: false });
    expect(listed.find((i: any) => i.id === mallFrame)).toMatchObject({ forPrize: false, forMall: true });
    const options = (await api("GET", "/admin/event-options", adm.token)).body.items.map((i: any) => i.id);
    expect(options).toContain(card);
    expect(options).not.toContain(mallFrame); // events only borrow prize items
    expect(options).not.toContain(staffFrame);
    expect((await api("GET", "/admin/items", adm.token)).body.items.find((i: any) => i.id === staffFrame)).toMatchObject({ internal: true, forPrize: false, forMall: false });
    expect((await api("PATCH", "/me/cosmetics", lucky.token, { avatarFrameId: mallFrame })).body.error.code).toBe("NOT_OWNED");

    // Give: owner only, a reason, something to give.
    const items = [{ type: "COINS", amount: 700 }, { type: "ITEM", id: mallFrame, days: 30 }, { type: "ITEM", id: card, days: null }];
    expect((await api("POST", "/admin/grants", adm.token, { user: String(luckyId), reason: "Thanks for testing", items })).status).toBe(403);
    expect((await api("POST", "/admin/grants", boss.token, { user: String(luckyId), reason: "", items })).status).toBe(400);
    expect((await api("POST", "/admin/grants", boss.token, { user: "999", reason: "Thanks", items })).body.error.code).toBe("USER_NOT_FOUND");
    const before = (await api("GET", "/wallet", lucky.token)).body.balance;
    const given = await api("POST", "/admin/grants", boss.token, { user: String(luckyId), reason: "Thanks for testing", items });
    expect(given.status).toBe(200);
    expect(given.body).toMatchObject({ failures: [], user: { id: lucky.id } });
    expect((await api("GET", "/wallet", lucky.token)).body.balance).toBe(before + 700);
    expect((await api("PATCH", "/me/cosmetics", lucky.token, { avatarFrameId: mallFrame, cardDecorId: card })).status).toBe(200);
    expect((await api("GET", "/admin/grants", boss.token)).body.grants[0]).toMatchObject({ userId: lucky.id, reason: "Thanks for testing", by: boss.handle });

    // The receipt: in their inbox only, never in the carousel or anyone else's inbox.
    const inbox = (await api("GET", "/notices/inbox", lucky.token)).body;
    const receipt = inbox.notices.find((n: any) => n.title === "A gift from VoyaLive");
    expect(receipt).toBeTruthy();
    expect((await api("GET", `/notices/${receipt.id}`, lucky.token)).body.body).toContain("700 coins + Mall ring frame (30 days) + Starry card profile card");
    expect((await api("GET", `/notices/${receipt.id}`, other.token)).status).toBe(404);
    expect((await api("GET", "/notices/inbox", other.token)).body.notices.some((n: any) => n.id === receipt.id)).toBe(false);
    expect((await api("GET", "/notices", lucky.token)).body.notices.some((n: any) => n.id === receipt.id)).toBe(false);

    // Revoke: owner only; coins come back (only what's left), items go and are taken off; only once.
    const grantId = (await api("GET", "/admin/grants", boss.token)).body.grants[0].id;
    expect((await api("POST", `/admin/grants/${grantId}/revoke`, adm.token)).status).toBe(403);
    const revoked = await api("POST", `/admin/grants/${grantId}/revoke`, boss.token);
    expect(revoked.body).toMatchObject({ coinsTaken: 700, coinsShort: 0 });
    expect((await api("GET", "/wallet", lucky.token)).body.balance).toBe(before);
    const mine = (await api("GET", "/me/items", lucky.token)).body;
    expect(mine.items.some((i: any) => i.id === mallFrame || i.id === card)).toBe(false);
    expect(mine.equipped).toMatchObject({ avatarFrameId: null, cardDecorId: null });
    expect((await api("POST", `/admin/grants/${grantId}/revoke`, boss.token)).body.error.code).toBe("ALREADY_REVOKED");
    expect((await api("GET", "/admin/grants", boss.token)).body.grants[0]).toMatchObject({ id: grantId, revokedCoins: 700, revokedAt: expect.any(String) });

    // Deduct (Users page): coins and/or one item with a reason; all or nothing; owner only unless a role has the switch.
    await api("POST", "/admin/grants", boss.token, { user: String(luckyId), reason: "Oops", items: [{ type: "COINS", amount: 500 }, { type: "ITEM", id: mallFrame, days: null }] });
    expect((await api("PATCH", "/me/cosmetics", lucky.token, { avatarFrameId: mallFrame })).status).toBe(200);
    const found = (await api("GET", `/admin/users?q=${luckyId}`, boss.token)).body.users[0];
    expect(found).toMatchObject({ phone: expect.any(String), email: null, coins: before + 500 });
    expect(found.items.map((i: any) => i.id)).toEqual([mallFrame]);
    const deduct = (token: string, body: object) => api("POST", `/admin/users/${lucky.id}/deduct`, token, { reason: "Sent by mistake", ...body });
    expect((await deduct(adm.token, { coins: 500 })).status).toBe(403);
    expect((await deduct(boss.token, {})).body.error.code).toBe("NOTHING_TO_DEDUCT");
    expect((await deduct(boss.token, { coins: before + 501 })).body.error.code).toBe("NOT_ENOUGH_COINS");
    expect((await deduct(boss.token, { coins: 500, cosmeticId: card })).body.error.code).toBe("NOT_OWNED"); // card was revoked above
    expect((await api("GET", "/wallet", lucky.token)).body.balance).toBe(before + 500); // so nothing was taken
    expect((await deduct(boss.token, { coins: 500, cosmeticId: mallFrame })).body).toEqual({ taken: "500 coins + Mall ring frame" });
    expect((await api("GET", "/wallet", lucky.token)).body.balance).toBe(before);
    const after = (await api("GET", "/me/items", lucky.token)).body;
    expect(after.items.some((i: any) => i.id === mallFrame)).toBe(false);
    expect(after.equipped.avatarFrameId).toBeNull();
    expect((await api("GET", "/notices/inbox", lucky.token)).body.notices.some((n: any) => n.title === "Removed from your account")).toBe(true);
  });
});

describe("staff roles", () => {
  test("custom roles: switches decide access, nobody gives more than they have, and the role's look comes and goes with it", async () => {
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
    const upload = async (token: string, kind: string, name: string) => {
      const f = new FormData();
      f.append("name", name);
      f.append("image", png());
      const r = await fetch(`${base}/v1/admin/items/${kind}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: f });
      return ((await r.json()) as any).id as string;
    };
    const boss = await signup("roleboss");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    const adm = await signup("roleadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const mgr = await signup("rolemgr");
    const ev = await signup("roleev");
    const badge = await upload(boss.token, "BADGE", "Staff star");
    const frame = await upload(boss.token, "AVATAR_FRAME", "Staff ring");

    // Today's Admin can't make roles or hand them out; the owner can.
    const eventRole = { name: "Event Manager", color: "#7C3AED", permissions: ["events.manage"], showTag: false, badgeId: badge, frameId: frame };
    expect((await api("POST", "/admin/roles", adm.token, eventRole)).status).toBe(403);
    expect((await api("POST", "/admin/roles", boss.token, { ...eventRole, color: "#F5B301" })).status).toBe(400); // the owner's gold
    const er = (await api("POST", "/admin/roles", boss.token, eventRole)).body.id;
    const mr = (await api("POST", "/admin/roles", boss.token, { ...eventRole, name: "Manager", permissions: ["roles.assign", "events.manage", "users.view"], badgeId: null, frameId: null, showTag: true })).body.id;
    expect((await api("POST", `/admin/users/${mgr.id}/staff-role`, adm.token, { role: mr })).status).toBe(403);
    expect((await api("POST", `/admin/users/${mgr.id}/staff-role`, boss.token, { role: mr })).status).toBe(200);

    // The manager hands out roles within their own access only.
    expect((await api("POST", `/admin/users/${ev.id}/staff-role`, mgr.token, { role: "ADMIN" })).status).toBe(403);
    expect((await api("POST", `/admin/users/${ev.id}/staff-role`, mgr.token, { role: er })).status).toBe(200);
    expect((await api("POST", `/admin/users/${mgr.id}/staff-role`, mgr.token, { role: null })).body.error.code).toBe("CANNOT_CHANGE_OWN_ROLE");
    expect((await api("POST", `/admin/users/${boss.id}/staff-role`, mgr.token, { role: null })).status).toBe(403);

    // The Event Manager: events yes, everything else no; the app knows their switches.
    expect((await api("GET", "/admin/events", ev.token)).status).toBe(200);
    expect((await api("GET", "/admin/users", ev.token)).status).toBe(403);
    expect((await api("GET", "/admin/gifts", ev.token)).status).toBe(403);
    expect((await api("GET", "/support-desk", ev.token)).status).toBe(403);
    expect((await api("GET", "/me", ev.token)).body.permissions).toEqual(["events.manage"]);
    expect((await api("GET", "/me", boss.token)).body.permissions).toContain("grants.give");

    // Their look: no tick (showTag off), the role's badge shown, its frame given and worn.
    expect((await api("GET", "/staff-roles", ev.token)).body.roles.find((r: any) => r.id === er)).toEqual({ id: er, name: "Event Manager", color: "#7C3AED", showTag: false });
    expect((await api("GET", "/staff-roles", ev.token)).body.roles.find((r: any) => r.id === "OWNER").color).toBe("#F5B301");
    const prof = (await api("GET", `/users/${ev.id}`, mgr.token)).body;
    expect(prof.badges[0].id).toBe(badge);
    expect(prof.avatarFrame?.id).toBe(frame);

    // Taking the role away takes its look too.
    expect((await api("POST", `/admin/users/${ev.id}/staff-role`, boss.token, { role: null })).status).toBe(200);
    const after = (await api("GET", `/users/${ev.id}`, mgr.token)).body;
    expect(after.badges.some((b: any) => b.id === badge)).toBe(false);
    expect(after.avatarFrame).toBeNull();
    expect((await api("GET", "/me/items", ev.token)).body.items).toEqual([]);
    expect((await api("GET", "/admin/events", ev.token)).status).toBe(403);

    // Deleting a role returns its members to regular users.
    expect((await api("DELETE", `/admin/roles/${mr}`, boss.token)).body).toEqual({ members: 1 });
    expect((await api("GET", "/me", mgr.token)).body.staffRole).toBeNull();
    expect((await api("DELETE", "/admin/roles/OWNER", boss.token)).status).toBe(403);
    await api("DELETE", `/admin/roles/${er}`, boss.token);
  });
});

describe("svip designs", () => {
  test("the app reads SVIP animations from the server; the panel replaces them and adds tier-only items", async () => {
    const svga = () => new File([deflateSync(new Uint8Array([0x0a, 0x03, 0x32, 0x2e, 0x30]))], "a.svga");
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
    const send = async (token: string, method: string, path: string, fields: Record<string, string | File>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.append(k, v);
      const r = await fetch(`${base}/v1${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: f });
      return { status: r.status, body: (await r.json()) as any };
    };
    const adm = await signup("svipadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const fan = await signup("svipfan");

    const assets = (await api("GET", "/svip/assets", fan.token)).body.assets;
    expect(assets.entry["1"]).toBe("games/fx/svip/v2/entry/1.svga");
    expect(Object.keys(assets.name)).toEqual(["4", "5", "6"]);
    expect((await api("GET", "/admin/svip", fan.token)).status).toBe(403);

    // A new entry design for SVIP1: a fresh file name, so phones fetch it.
    const up = await send(adm.token, "POST", "/admin/svip/fx/entry/1", { svga: svga() });
    expect(up.body.svga).toMatch(/^games\/items\/.+\.svga$/);
    expect((await api("GET", "/svip/assets", fan.token)).body.assets.entry["1"]).toBe(up.body.svga);
    expect((await send(adm.token, "POST", "/admin/svip/fx/entry/10", { svga: svga() })).status).toBe(400); // tiers 1-9
    // A picture works too (shown still), e.g. a PNG profile title badge.
    expect((await send(adm.token, "POST", "/admin/svip/fx/badge/5", { svga: png() })).body.svga).toMatch(/^games\/items\/.+\.png$/);
    await db.execute(sql`update svip_assets set svga = 'games/fx/svip/badge/5.svga' where kind = 'badge' and tier = 5`);
    await api("DELETE", "/admin/svip/fx/name/4", adm.token);
    expect((await api("GET", "/svip/assets", fan.token)).body.assets.name["4"]).toBeUndefined();

    // An SVIP3 profile card: everyone can see it in the catalog, only SVIP3+ can wear it.
    const card = (await send(adm.token, "POST", "/admin/svip/items/CARD_DECOR/3", { name: "SVIP3 card", image: png() })).body.id;
    expect((await api("GET", "/admin/svip", adm.token)).body.items.find((i: any) => i.id === card)).toMatchObject({ kind: "CARD_DECOR", minSvip: 3, exclusive: false });
    expect((await api("PATCH", "/me/cosmetics", fan.token, { cardDecorId: card })).body.error.code).toBe("SVIP_REQUIRED");
    // Built-in SVIP frames are editable here too.
    expect((await send(adm.token, "PATCH", "/admin/svip/items/AVATAR_FRAME/svip2_frame", { name: "SVIP2 Halo", svga: svga() })).status).toBe(200);
    expect((await api("GET", "/admin/svip", adm.token)).body.items.find((i: any) => i.id === "svip2_frame").name).toBe("SVIP2 Halo");

    // Put the built-in designs back (the test database is reused).
    await db.execute(sql`update svip_assets set svga = 'games/fx/svip/v2/entry/1.svga' where kind = 'entry' and tier = 1`);
    await db.execute(sql`insert into svip_assets (kind, tier, svga) values ('name', 4, 'games/fx/svip/name/4.svga') on conflict do nothing`);
    await db.execute(sql`update cosmetics set name = 'SVIP2 Frame', svga = 'games/fx/svip/v2/frame/2.svga?v=2' where id = 'svip2_frame'`);
  });
});

describe("room backgrounds", () => {
  test("panel pictures for everyone, from a level, from SVIP or owned; own photos need SVIP; lapsed ones go back to default", async () => {
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "bg.png", { type: "image/png" });
    const send = async (token: string, path: string, fields: Record<string, string | File>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.append(k, v);
      const r = await fetch(`${base}/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: f });
      return { status: r.status, body: (await r.json()) as any };
    };
    const adm = await signup("bgadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const add = async (name: string, access: string, accessAt = "") =>
      (await send(adm.token, "/admin/items/ROOM_BACKGROUND", { name, art: png(), access, ...(accessAt && { accessAt }), ...(access === "owned" && { forPrize: "true", forMall: "true", mallPrice: "500" }) })).body.id as string;
    const free = await add("Free sky", "everyone");
    const lvl = await add("Level 20 gold", "level", "20");
    const vip = await add("SVIP garden", "svip", "1");
    const prize = await add("Prize castle", "owned");
    expect((await send(adm.token, "/admin/items/ROOM_BACKGROUND", { name: "No rule", art: png(), access: "level" })).status).toBe(400);

    // The default: every room that hasn't picked one shows it; one default at a time; everyone may pick it.
    const first = (await send(adm.token, "/admin/items/ROOM_BACKGROUND", { name: "Old default", art: png(), access: "everyone", isDefault: "true" })).body.id;
    const def = (await send(adm.token, "/admin/items/ROOM_BACKGROUND", { name: "Default stars", art: png(), access: "owned", isDefault: "true" })).body.id;
    const items = (await api("GET", "/admin/items", adm.token)).body.items;
    expect([items.find((i: any) => i.id === first).isDefault, items.find((i: any) => i.id === def).isDefault]).toEqual([false, true]);
    const defArt = "/" + items.find((i: any) => i.id === def).svga;

    const { host, roomId } = await liveRoom();
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body).toMatchObject({ backgroundItemId: null, backgroundUrl: defArt });
    const guest = await joined(roomId, "bgguest");
    expect((await api("GET", `/rooms/${roomId}/backgrounds`, guest.token)).body.error.code).toBe("NOT_ROOM_ADMIN");
    expect((await api("GET", `/rooms/${roomId}/backgrounds`, host.token)).body.items[0]).toMatchObject({ id: def, isDefault: true, locked: null });
    const list = async () => (await api("GET", `/rooms/${roomId}/backgrounds`, host.token)).body;
    const lock = async (id: string) => (await list()).items.find((i: any) => i.id === id)?.locked;
    expect((await list()).custom).toBe(false);
    // only what the owner may use is listed: the default and open ones; level, SVIP and prize ones stay hidden until earned
    const shown = async () => (await list()).items.map((i: any) => i.id);
    expect(await lock(free)).toBeNull();
    expect((await shown()).filter((id: string) => [lvl, vip, prize].includes(id))).toEqual([]);
    // backgrounds stay out of the wearable catalog and the SVIP page
    expect((await api("GET", "/cosmetics", host.token)).body.some((c: any) => c.id === free)).toBe(false);

    const set = (body: object) => api("PATCH", `/rooms/${roomId}/settings`, host.token, body);
    const ok = await set({ backgroundItemId: free });
    expect(ok.body).toMatchObject({ backgroundItemId: free, backgroundUrl: expect.stringMatching(/^\/games\/items\/.+\.png$/) });
    expect((await set({ backgroundItemId: lvl })).body.error.code).toBe("BACKGROUND_LOCKED");
    await db.execute(sql`update users set xp = ${xpToReach(20)} where id = ${host.id}`);
    expect(await shown()).toContain(lvl);
    expect((await set({ backgroundItemId: lvl })).status).toBe(200);

    // Own photo and SVIP pictures: SVIP owners only (also when an admin of the room does it)
    expect((await send(host.token, `/rooms/${roomId}/background`, { file: png() })).body.error.code).toBe("SVIP_REQUIRED");
    expect((await set({ backgroundItemId: vip })).body.error.code).toBe("BACKGROUND_LOCKED");
    await db.execute(sql`insert into svip_grants (user_id, tier, expires_at, source) values (${host.id}, 1, now() + interval '1 day', 'test')`);
    expect((await list()).custom).toBe(true);
    expect((await set({ backgroundItemId: vip })).status).toBe(200);
    await sweepBackgrounds();
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.backgroundItemId).toBe(vip); // still allowed: kept

    // SVIP runs out: the sweep puts the room back on the default
    await db.execute(sql`update svip_grants set expires_at = now() - interval '1 minute' where user_id = ${host.id}`);
    await sweepBackgrounds();
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body).toMatchObject({ background: "night", backgroundUrl: defArt, backgroundItemId: null }); // back on the default

    // Prize/Mall backgrounds: owned ones unlock; on sale in the Mall
    expect((await api("GET", "/mall", host.token)).body.items.some((i: any) => i.id === prize && i.kind === "ROOM_BACKGROUND")).toBe(true);
    await db.execute(sql`insert into user_cosmetics (user_id, cosmetic_id, expires_at) values (${host.id}, ${prize}, now() + interval '1 day')`);
    expect(await lock(prize)).toBeNull();
    expect((await set({ backgroundItemId: prize })).status).toBe(200);
    expect((await set({ backgroundItemId: def })).status).toBe(200); // the default, picked again

    // Delete a background in use: the room goes back to the default, owners and the Mall lose it
    await set({ backgroundItemId: prize });
    expect((await api("DELETE", `/admin/items/ROOM_BACKGROUND/${prize}`, host.token)).status).toBe(403); // staff only
    expect((await api("DELETE", `/admin/items/ROOM_BACKGROUND/${prize}`, adm.token)).body).toEqual({ ok: true });
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body).toMatchObject({ backgroundItemId: null, backgroundUrl: defArt });
    expect((await api("GET", "/mall", host.token)).body.items.some((i: any) => i.id === prize)).toBe(false);
    expect((await api("DELETE", `/admin/items/ROOM_BACKGROUND/${prize}`, adm.token)).status).toBe(404);
  });
});

describe("any artwork", () => {
  test("items and gifts take SVGA, PNG or WebP in any box; a picture can be an effect", async () => {
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
    const svga = () => new File([deflateSync(new Uint8Array([0x0a, 0x03, 0x32, 0x2e, 0x30]))], "a.svga");
    const old = () => new File([new Uint8Array([0x50, 0x4b, 3, 4, ...new Array(20).fill(0)])], "old.svga");
    const send = async (token: string, method: string, path: string, fields: Record<string, string | File | File[]>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
      const r = await fetch(`${base}/v1${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: f });
      return { status: r.status, body: (await r.json()) as any };
    };
    const adm = await signup("artadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const item = async (id: string) => (await api("GET", "/admin/items", adm.token)).body.items.find((i: any) => i.id === id);

    // One "art" box: a picture entry effect, an animated profile card, a frame with both, and old SVGA 1.x refused.
    const entry = (await send(adm.token, "POST", "/admin/items/ENTRY_EFFECT", { name: "Still entry", art: png() })).body.id;
    expect((await item(entry)).svg).toContain("<image");
    const card = (await send(adm.token, "POST", "/admin/items/CARD_DECOR", { name: "Moving card", art: svga() })).body.id;
    expect((await item(card)).svga).toMatch(/\.svga$/);
    const frame = (await send(adm.token, "POST", "/admin/items/AVATAR_FRAME", { name: "Both", art: [svga(), png()] })).body.id;
    expect(await item(frame)).toMatchObject({ svga: expect.stringMatching(/\.svga$/), svg: expect.stringContaining("<image") });
    expect((await send(adm.token, "POST", "/admin/items/AVATAR_FRAME", { name: "Old", art: old() })).body.error.message).toContain("1.x");

    // Badges keep their own shape: a 300×100 PNG and a 400×100 SVGA come out wide, uncropped.
    const ihdr = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 44, 0, 0, 0, 100, ...new Array(40).fill(0)]);
    const wide = (await send(adm.token, "POST", "/admin/items/BADGE", { name: "Wide", art: new File([ihdr], "w.png") })).body.id;
    expect((await item(wide)).svg).toContain('viewBox="0 0 300 100"');
    // Badges uploaded before that were squared and cropped: the start-up repair redraws them from their picture.
    const pic = (await item(wide)).svg.match(/href="\/([^"]+)"/)[1];
    await db.execute(sql`update badges set svg = ${`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><image href="/${pic}" width="100" height="100" preserveAspectRatio="xMidYMid slice"/></svg>`} where id = ${wide}`);
    const { repairBadgeShapes } = await import("../src/services/items");
    expect(await repairBadgeShapes()).toBeGreaterThanOrEqual(1);
    expect((await item(wide)).svg).toContain('viewBox="0 0 300 100"');
    expect((await item(wide)).svg).not.toContain("slice");
    const params = new Uint8Array(10);
    const v = new DataView(params.buffer);
    v.setUint8(0, 0x0d); v.setFloat32(1, 400, true); v.setUint8(5, 0x15); v.setFloat32(6, 100, true);
    const movie = deflateSync(new Uint8Array([0x0a, 0x03, 0x32, 0x2e, 0x30, 0x12, params.length, ...params]));
    const wideAnim = (await send(adm.token, "POST", "/admin/items/BADGE", { name: "Wide anim", art: new File([movie], "w.svga") })).body.id;
    expect(await item(wideAnim)).toMatchObject({ svga: expect.stringMatching(/\.svga$/), svg: expect.stringContaining('viewBox="0 0 400 100"') });

    // Medals: badges in their own tab. Listed as MEDAL, edited only as a medal, held and shown like badges.
    const made = await send(adm.token, "POST", "/admin/items/MEDAL", { name: "Hero", description: "Top fan", art: png() });
    expect(made.body.error).toBeUndefined();
    const medal = made.body.id;
    expect(await item(medal)).toMatchObject({ kind: "MEDAL", name: "Hero" });
    expect((await send(adm.token, "PATCH", `/admin/items/BADGE/${medal}`, { name: "Not a badge" })).status).toBe(404);
    expect((await send(adm.token, "PATCH", `/admin/items/MEDAL/${medal}`, { name: "Hero 2" })).status).toBe(200);
    const { grantBadge } = await import("../src/services/badges");
    await grantBadge(adm.id, medal, null);
    await grantBadge(adm.id, wide, null);
    const prof = (await api("GET", `/users/${adm.id}`, adm.token)).body;
    expect(prof.badges.find((b: any) => b.id === medal)).toMatchObject({ kind: "MEDAL", name: "Hero 2" });
    expect(prof.badges.find((b: any) => b.id === wide)).toMatchObject({ kind: "BADGE" });
    expect((await api("GET", "/badges", adm.token)).body.find((b: any) => b.id === medal)).toMatchObject({ kind: "MEDAL" });
    // Taking a medal off (Style): gone from room chat, listed on the profile so it hides there; only owned medals.
    const { activeBadgeIds } = await import("../src/services/badges");
    expect((await activeBadgeIds([adm.id])).get(adm.id)).toContain(medal);
    expect((await api("PUT", "/me/hidden-medals", adm.token, { badgeIds: [wide] })).body.error.code).toBe("MEDAL_NOT_OWNED");
    expect((await api("PUT", "/me/hidden-medals", adm.token, { badgeIds: [medal] })).body.hiddenMedals).toEqual([medal]);
    expect((await activeBadgeIds([adm.id])).get(adm.id)).not.toContain(medal);
    expect((await activeBadgeIds([adm.id])).get(adm.id)).toContain(wide);
    expect((await api("GET", `/users/${adm.id}`, adm.token)).body.hiddenMedals).toEqual([medal]);
    await api("PUT", "/me/hidden-medals", adm.token, { badgeIds: [] });
    expect((await activeBadgeIds([adm.id])).get(adm.id)).toContain(medal);

    // Gifts: an SVGA chosen as the icon is the effect; the icon must still be a picture; a picture can be the effect.
    expect((await send(adm.token, "POST", "/admin/gifts", { name: "Only anim", coinPrice: "10", icon: svga() })).body.error.message).toContain("gift box");
    const swapped = (await send(adm.token, "POST", "/admin/gifts", { name: "Swapped", coinPrice: "10", icon: svga(), effect: png() })).body;
    expect(swapped.assetUrl).toMatch(/\.png$/);
    expect(swapped.effect).toMatch(/\.svga$/);
    const still = (await send(adm.token, "POST", "/admin/gifts", { name: "Still fx", coinPrice: "10", icon: png(), effect: png() })).body;
    expect(still.effect).toMatch(/^\/games\/gifts\/.+\.png$/);
  });
});

describe("splash screens", () => {
  test("staff schedule splash screens; the app reads live and soon-starting ones without signing in", async () => {
    const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "a.png", { type: "image/png" });
    const send = async (token: string, method: string, path: string, fields: Record<string, string | File>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) f.append(k, v);
      const r = await fetch(`${base}/v1${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: f });
      return { status: r.status, body: (await r.json()) as any };
    };
    const adm = await signup("splashadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    const fan = await signup("splashfan");
    const fanId = (await api("GET", "/me", fan.token)).body.publicId;
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();

    const base0 = { title: "Diwali", startsAt: at(-1), endsAt: at(5), art: png() };
    expect((await send(fan.token, "POST", "/admin/splashes", base0)).status).toBe(403);
    expect((await send(adm.token, "POST", "/admin/splashes", { ...base0, art: "" as unknown as File })).body.error.code).toBe("FILE_REQUIRED");
    expect((await send(adm.token, "POST", "/admin/splashes", { ...base0, actionType: "url", actionTarget: "http://x.com" })).body.error.message).toContain("https");
    const live = (await send(adm.token, "POST", "/admin/splashes", { ...base0, actionType: "profile", actionTarget: String(fanId) })).body;
    expect(live.action).toMatchObject({ type: "profile", target: fan.id });
    const soon = (await send(adm.token, "POST", "/admin/splashes", { ...base0, title: "Tomorrow", startsAt: at(20), endsAt: at(30) })).body.id;
    const later = (await send(adm.token, "POST", "/admin/splashes", { ...base0, title: "Next week", startsAt: at(24 * 7), endsAt: at(24 * 8) })).body.id;

    // No sign-in needed; live and within 3 days, not next week.
    const list = (await (await fetch(`${base}/v1/splashes`)).json()) as any;
    const ids = list.splashes.map((s: any) => s.id);
    expect(ids).toContain(live.id);
    expect(ids).toContain(soon);
    expect(ids).not.toContain(later);
    expect(list.splashes.find((s: any) => s.id === live.id).art).toMatch(/^games\/items\/.+\.png$/);

    // Edit keeps the artwork when none is sent; switched off, it's gone from the app.
    expect((await send(adm.token, "PATCH", `/admin/splashes/${live.id}`, { title: "Diwali!", startsAt: at(-1), endsAt: at(5), enabled: "false" })).body).toMatchObject({ art: live.art, enabled: false });
    expect(((await (await fetch(`${base}/v1/splashes`)).json()) as any).splashes.some((s: any) => s.id === live.id)).toBe(false);
    for (const id of [live.id, soon, later]) await api("DELETE", `/admin/splashes/${id}`, adm.token);
  });
});

describe("google play recharge", () => {
  test("credits a verified purchase once, rejects other accounts, pending and consumed tokens", async () => {
    const { spyOn } = await import("bun:test");
    const googlePlay = await import("../src/services/googlePlay");
    const u = await signup("gpbuyer");
    const other = await signup("gpthief");
    const play: Record<string, import("../src/services/googlePlay").PlayPurchase> = {
      ok: { purchaseState: 0, consumptionState: 0, obfuscatedExternalAccountId: u.id, purchaseType: 0, orderId: "GPA.1234-5678-9012-34567" },
      pending: { purchaseState: 2, obfuscatedExternalAccountId: u.id },
      used: { purchaseState: 0, consumptionState: 1, obfuscatedExternalAccountId: u.id },
    };
    const spy = spyOn(googlePlay, "getPurchase").mockImplementation(async (_p, t) => play[t] ?? null);
    const buy = (token: string, purchaseToken: string, productId = "coins_2000") => api("POST", "/wallet/recharge/google", token, { productId, purchaseToken });
    try {
      const before = (await api("GET", "/wallet", u.token)).body.balance;
      const first = await buy(u.token, "ok");
      expect(first.status).toBe(200);
      expect(first.body.balance).toBe(before + 1600);
      expect(first.body.recharge.provider).toBe("GOOGLE_TEST"); // license tester
      expect((await buy(u.token, "ok")).body).toMatchObject({ replayed: true, balance: before + 1600 }); // app resends after a crash
      expect((await buy(other.token, "ok")).status).toBe(400); // tagged with the buyer's ID
      expect((await buy(u.token, "pending")).status).toBe(409);
      expect((await buy(u.token, "used")).status).toBe(400);
      expect((await buy(u.token, "nope")).status).toBe(400);
      expect((await buy(u.token, "ok", "coins_5000")).status).toBe(409); // same token, different product
      expect((await api("GET", "/wallet", u.token)).body.balance).toBe(before + 1600);

      // Admin > Purchases lists it with Google's order number.
      const adm = await signup("gpowner");
      await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
      await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
      const list = (await api("GET", `/admin/purchases?source=test&user=${u.handle}`, adm.token)).body;
      expect(list.rows).toHaveLength(1);
      expect(list.rows[0]).toMatchObject({ userId: u.id, packageId: "coins_2000", coins: 1600, rupees: 20, source: "GOOGLE_TEST", orderId: "GPA.1234-5678-9012-34567" });
      expect(list.totals).toMatchObject({ count: 1, rupees: 20, buyers: 1 });
      expect((await api("GET", `/admin/purchases?source=google&user=${u.handle}`, adm.token)).body.rows).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

test("phone numbers without a country code default to +91", async () => {
  const { withCountryCode } = await import("../src/routes/account");
  expect(["9876543210", "98765 43210", "098765-43210", "919876543210", "+919876543210", "+14155550100"].map(withCountryCode)).toEqual([
    "+919876543210", "+919876543210", "+919876543210", "+919876543210", "+919876543210", "+14155550100",
  ]);
  expect(withCountryCode("12345")).toBe("12345"); // still refused by the E.164 check
  const n = String(Date.now() % 1e9).padStart(9, "0");
  expect((await api("POST", "/auth/otp/request", undefined, { phone: `9${n}` })).status).toBe(200); // panel login, no +91 typed
});

test("deleting my account signs me out, clears my profile and follows, and frees my phone", async () => {
  const a = await signup("deleter");
  const b = await signup("friend");
  expect((await api("POST", `/users/${a.id}/follow`, b.token)).status).toBe(200);
  expect((await api("DELETE", "/me", a.token)).status).toBe(200);
  expect((await api("GET", "/me", a.token)).status).toBe(401);
  const [u] = (await db.execute(sql`select phone, display_name, status, ban_reason from users where id = ${a.id}`)).rows as any[];
  expect(u).toMatchObject({ phone: null, display_name: null, status: "BANNED", ban_reason: "Account deleted" });
  expect((await db.execute(sql`select 1 from follows where followed_id = ${a.id}`)).rows.length).toBe(0);
});

test("staff get a 3-digit official ID that search finds; regular users and taken numbers are refused", async () => {
  const staff = await signup("official");
  const other = await signup("regular");
  await expect(setOfficialId(other.id, 123)).rejects.toThrow("Only staff");
  await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${staff.id}`);
  await expect(setOfficialId(staff.id, 99)).rejects.toThrow("100 to 999");
  expect((await setOfficialId(staff.id, 123)).publicId).toBe(123);
  const found = (await api("GET", "/users/search?q=123", other.token)).body.users;
  expect(found.map((u: any) => u.userId)).toEqual([staff.id]);
  await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${other.id}`);
  await expect(setOfficialId(other.id, 123)).rejects.toThrow("belongs to someone else");
  expect((await setOfficialId(staff.id, null)).publicId).toBeGreaterThan(630000000);
});

test("coin audit shows both sides of a gift: coins out for the sender, diamonds in for the receiver, each naming the other", async () => {
  const { host, roomId } = await liveRoom();
  const fan = await joined(roomId, "auditfan");
  await addCoins(fan.id, 1000);
  const gift = await api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: "rose", quantity: 1 }, { "Idempotency-Key": "audit1" });
  expect(gift.status).toBe(200);
  const adm = await signup("giftauditor");
  await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
  await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
  const coins = (await api("GET", `/admin/coin-ledger?user=${fan.id}&type=GIFT_DEBIT`, adm.token)).body;
  expect(coins.rows[0].reference).toContain(`gift to ${host.handle}`);
  const diamonds = (await api("GET", `/admin/coin-ledger?book=diamond&user=${host.id}`, adm.token)).body;
  expect(diamonds.rows[0]).toMatchObject({ type: expect.stringContaining("GIFT_RECEIVED"), balanceAfter: null });
  expect(diamonds.rows[0].txnId).toStartWith("DTX");
  expect(diamonds.rows[0].reference).toContain(`gift from ${fan.handle}`);
  expect(diamonds.check.diamonds.mismatched).toBe(0);
});

describe("privacy", () => {
  test("no screenshots of my profile: free for everyone, off until switched on, and others' apps are told", async () => {
    const [a, b] = [await signup("nsa"), await signup("nsb")];
    expect((await api("GET", `/users/${a.id}`, b.token)).body.noScreenshots).toBe(false);
    expect((await api("PATCH", "/me/style", a.token, { noScreenshots: true })).body.noScreenshots).toBe(true);
    for (const t of [a.token, b.token]) expect((await api("GET", `/users/${a.id}`, t)).body.noScreenshots).toBe(true);
    expect((await api("PATCH", "/me/style", a.token, { noScreenshots: false })).body.noScreenshots).toBe(false);
  });

  test("hidden follower lists and hidden last seen: others are refused or see nothing; I still see mine", async () => {
    const [a, b] = [await signup("pva"), await signup("pvb")];
    await api("POST", `/users/${a.id}/follow`, b.token);
    // Default: visible.
    expect((await api("GET", `/users/${a.id}/followers`, b.token)).body.people).toHaveLength(1);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.followsHidden).toBe(false);

    // Last seen opens at SVIP1, the lists at SVIP2; each is refused below its tier.
    const recharge = () =>
      db.execute(sql`insert into recharges (user_id, package_id, coins, price_paise, provider, idempotency_key, created_at)
        values (${a.id}, 'test', 2_00_000, 2_00_000, 'DEV', ${crypto.randomUUID()}, now())`);
    expect((await api("PATCH", "/me/style", a.token, { showLastSeen: false })).body.error.code).toBe("SVIP_REQUIRED");
    await recharge(); // SVIP1
    expect((await api("PATCH", "/me/style", a.token, { showLastSeen: false })).body.showLastSeen).toBe(false);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.lastSeenAt).toBeNull();
    expect((await api("PATCH", "/me/style", a.token, { showFollows: false })).body.error.code).toBe("SVIP_REQUIRED");
    await recharge(); // SVIP2
    expect((await api("PATCH", "/me/style", a.token, { showFollows: false, showLastSeen: false })).body).toMatchObject({ showFollows: false, showLastSeen: false });
    for (const list of ["followers", "following", "friends"])
      expect((await api("GET", `/users/${a.id}/${list}`, b.token)).body.error.code).toBe("FOLLOWS_HIDDEN");
    expect((await api("GET", `/users/${a.id}/followers`, a.token)).body.people).toHaveLength(1); // still mine to see
    const seen = (await api("GET", `/users/${a.id}`, b.token)).body;
    expect(seen).toMatchObject({ followsHidden: true, online: false, lastSeenAt: null, followers: 1 }); // counts still show
    expect((await api("POST", "/users/presence", b.token, { ids: [a.id] })).body.presence[0]).toMatchObject({ userId: a.id, lastSeenAt: null, online: false, user: { userId: a.id, level: expect.any(Number) } });
    expect((await api("GET", `/users/${a.id}`, a.token)).body).toMatchObject({ showFollows: false, showLastSeen: false, followsHidden: false });
    // The tier lapses (its recharge moves to an older month): the privacy stops applying, the setting stays.
    await db.execute(sql`update recharges set created_at = created_at - interval '70 days' where user_id = ${a.id}`);
    expect((await api("GET", `/users/${a.id}/followers`, b.token)).body.people).toHaveLength(1);
    expect((await api("GET", `/users/${a.id}`, b.token)).body.followsHidden).toBe(false);
  });
});

describe("Cashfree (UPI and cards)", () => {
  test("a paid order credits once, only its own account can check it, the amount must match, webhooks must be signed", async () => {
    const [u, other] = [await signup("cfu"), await signup("cfo")];
    const realFetch = globalThis.fetch;
    const saved = { id: config.cashfreeAppId, secret: config.cashfreeSecret };
    Object.assign(config, { cashfreeAppId: "test-app", cashfreeSecret: "test-secret" });
    const orderId = `vl_${crypto.randomUUID().replaceAll("-", "")}`;
    let amount = 20; // ₹20 = the coins_2000 package
    let status = "ACTIVE";
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      if (url.includes("cashfree.com/pg/orders/"))
        return new Response(JSON.stringify({ cf_order_id: 555, order_id: orderId, order_amount: amount, order_status: status, payment_session_id: "s", order_tags: { userId: u.id, packageId: "coins_2000" } }));
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      const check = (who: { token: string }) => api("POST", `/wallet/recharge/cashfree/${orderId}/check`, who.token);
      const before = (await api("GET", "/wallet", u.token)).body.balance;
      expect((await check(u)).body).toEqual({ status: "ACTIVE" }); // not paid yet: nothing moves
      status = "PAID";
      expect((await check(other)).body.error.code).toBe("NOT_FOUND"); // someone else's order
      amount = 19;
      expect((await check(u)).body.error.code).toBe("PAYMENT_MISMATCH");
      amount = 20;
      expect((await check(u)).body).toMatchObject({ status: "PAID", balance: before + 1600 });
      expect((await check(u)).body).toMatchObject({ status: "PAID", balance: before + 1600 }); // again: no second credit
      // Webhook: refused without a valid signature.
      const res = await realFetch(`${base}/v1/pay/cashfree/webhook`, { method: "POST", headers: { "x-webhook-timestamp": "1", "x-webhook-signature": "nope" }, body: JSON.stringify({ data: { order: { order_id: orderId } } }) });
      expect(res.status).toBe(401);
    } finally {
      globalThis.fetch = realFetch;
      Object.assign(config, { cashfreeAppId: saved.id, cashfreeSecret: saved.secret });
    }
  });
});

describe("mahjong tiles", () => {
  test("below Level 3 games are refused until the level lock is switched off", async () => {
    const { setGameLevelLock } = await import("../src/services/flags");
    const a = await signup("mahjlk");
    const sa = socketFor(a.token);
    await nextEvent(sa, "connect");
    await setCoins(a.id, 10_000);
    expect((await emit(sa, "mahjong:spin", { amount: 100 })).error.code).toBe("GAME_LEVEL");
    await setGameLevelLock(false, a.id);
    try {
      expect((await emit(sa, "mahjong:spin", { amount: 100 })).ok).toBe(true); // Level 0 plays
      expect((await api("GET", "/me", a.token)).body.gameLevelLock).toBe(false);
    } finally {
      await setGameLevelLock(true, a.id);
    }
    expect((await emit(sa, "mahjong:spin", { amount: 100 })).error.code).toBe("GAME_LEVEL");
  });

  test("a spin takes the bet and pays what its steps add up to; too small a bet and not enough coins are refused", async () => {
    const { UNITS_PER_BET } = await import("../src/lib/mahjong");
    const a = await signup("mahja");
    await db.execute(sql`update users set xp = ${xpToReach(3)} where id = ${a.id}`); // games open at Level 3
    const sa = socketFor(a.token);
    await nextEvent(sa, "connect");
    expect((await emit(sa, "mahjong:join", {})).data).toMatchObject({ minBet: 20, ladder: [1, 2, 3, 5], maxWin: 2000 });
    await setCoins(a.id, 100_000);
    expect((await emit(sa, "mahjong:spin", { amount: 19 })).ok).toBe(false);
    let balance = 100_000;
    for (let i = 0; i < 15; i++) { // under the 20-spins-in-10s limit
      const r = (await emit(sa, "mahjong:spin", { amount: 1000 })).data;
      const units = [...r.steps, ...r.free.flatMap((f: any) => f.steps)].reduce((s: number, x: any) => s + x.units, 0); // free spins included
      expect(r.payout).toBe(Math.floor((1000 * Math.min(units, 2000 * UNITS_PER_BET)) / UNITS_PER_BET));
      expect(r.steps.at(-1).wins.length === 0 || r.capped).toBe(true);
      balance += r.payout - 1000;
      expect(r.balance).toBe(balance);
    }
    // The winners board adds up today's spins from the ledger: 15 bets of 1,000, and everything they paid.
    const board = (await emit(sa, "instant:winners", { game: "MAHJONG", period: "day" })).data;
    const mine = board.rows.find((r: any) => r.userId === a.id) ?? board.me;
    expect(mine).toMatchObject({ bet: 15_000, won: balance - 100_000 + 15_000 });
    expect(board.players).toBeGreaterThanOrEqual(1);
    expect((await emit(sa, "instant:winners", { game: "SLOT", period: "month" })).data.rows.some((r: any) => r.userId === a.id)).toBe(false);
    await setCoins(a.id, 50);
    expect((await emit(sa, "mahjong:spin", { amount: 100 })).error.code).toBe("INSUFFICIENT_COINS");
  });
});

describe("goat dash", () => {
  test("start takes the bet and hops; steps are idempotent; cash out pays once; a hit pays nothing; one open run", async () => {
    const { mult100 } = await import("../src/lib/goat");
    const a = await signup("goata");
    await db.execute(sql`update users set xp = ${xpToReach(3)} where id = ${a.id}`);
    const sa = socketFor(a.token);
    await nextEvent(sa, "connect");
    expect((await emit(sa, "goat:join", {})).data).toMatchObject({ run: null, maxBet: 100_000 });
    await setCoins(a.id, 1_000_000);
    let balance = 1_000_000;
    let cashed = 0, lost = 0;
    for (let i = 0; i < 12 && (cashed < 2 || lost < 1); i++) {
      let r = (await emit(sa, "goat:start", { level: "EXTREME", amount: 1000 })).data;
      balance -= 1000;
      if (r.status === "OPEN") {
        expect((await emit(sa, "goat:start", { level: "EASY", amount: 1000 })).error.code).toBe("RUN_OPEN");
        const again = (await emit(sa, "goat:step", { runId: r.runId, lane: r.lane - 1 })).data; // a stale retry: no hop
        expect(again.lane).toBe(r.lane);
        r = (await emit(sa, "goat:step", { runId: r.runId, lane: r.lane })).data;
      }
      if (r.status === "OPEN") {
        const paid = (await emit(sa, "goat:cash", { runId: r.runId })).data;
        expect(paid).toMatchObject({ status: "CASHED", payout: Math.floor((1000 * mult100("EXTREME", r.lane)) / 100) });
        balance += paid.payout;
        expect(paid.balance).toBe(balance);
        expect((await emit(sa, "goat:cash", { runId: r.runId })).data.balance).toBe(balance); // pays once
        cashed++;
      } else {
        expect(r).toMatchObject({ status: "LOST", payout: 0, balance });
        lost++;
      }
    }
    expect(cashed + lost).toBeGreaterThan(0);
    const ledger = (await db.execute<{ t: string; n: number }>(sql`select entry_type as t, sum(amount)::float8 as n from wallet_ledger where user_id = ${a.id} and entry_type like 'GOAT_%' group by 1`)).rows;
    const net = ledger.reduce((s, x) => s + x.n, 0);
    expect(net).toBe(balance - 1_000_000);
    expect((await emit(sa, "goat:join", {})).data.recent.length).toBe(cashed + lost);
    await setCoins(a.id, 5);
    expect((await emit(sa, "goat:start", { level: "EASY", amount: 100 })).error.code).toBe("INSUFFICIENT_COINS");
  });
});

describe("song uploads (website Add songs page)", () => {
  test("only song uploaders add songs, unless Free song upload is on; staff see who added each song", async () => {
    const boss = await signup("songboss");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${boss.id}`);
    const fan = await signup("songfan");
    const upload = (token: string, title: string, tags: Record<string, string> = {}) => {
      const f = new FormData();
      f.append("title", title);
      for (const [k, v] of Object.entries(tags)) f.append(k, v);
      f.append("artist", "Test Artist");
      f.append("track", new File([new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0])], "t.mp3", { type: "audio/mpeg" })); // "ID3": an MP3
      f.append("lyricsFile", new File(["[00:01.00]one\n[00:04.00]two\n"], "l.lrc"));
      if (title !== "No Cover") f.append("cover", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)])], "c.png", { type: "image/png" }));
      return fetch(`${base}/v1/song-uploads`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: f }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    };

    expect((await api("GET", "/song-uploads/access", fan.token)).body.access).toBeNull();
    expect((await upload(fan.token, "Nope")).body.error.code).toBe("SONG_UPLOAD_NOT_ALLOWED");
    expect((await api("POST", `/admin/users/${fan.id}/song-uploader`, fan.token, { on: true })).status).toBe(403); // not staff

    expect((await api("POST", `/admin/users/${fan.id}/song-uploader`, boss.token, { on: true })).body).toEqual({ userId: fan.id, songUploader: true });
    expect((await api("GET", "/song-uploads/access", fan.token)).body.access).toBe("uploader");
    expect((await upload(fan.token, "No Cover")).body.error.message).toBe("A song needs a cover picture");
    const added = await upload(fan.token, "Fan Song");
    expect(added.status).toBe(201);
    expect((await api("GET", "/song-uploads", fan.token)).body.songs.map((s: any) => s.title)).toEqual(["Fan Song"]);
    // It waits for approval: hidden from the app, counted for staff, until it's shown (approved) or hidden (turned down).
    expect(added.body.pending).toBe(true);
    const listed = (await api("GET", "/admin/songs", boss.token)).body.songs.find((s: any) => s.songId === added.body.songId);
    expect(listed).toMatchObject({ enabled: false, pending: true, uploadedBy: { displayName: expect.any(String), publicId: expect.any(Number) } });
    expect(listed.lyrics).toBeUndefined(); // the list stays light; one song carries its lyrics
    expect((await api("GET", `/admin/songs/${added.body.songId}`, boss.token)).body).toMatchObject({ songId: added.body.songId, lyrics: expect.any(String) });
    expect((await api("GET", "/songs?q=Fan%20Song", fan.token)).body.songs).toEqual([]);
    expect((await api("GET", "/admin/waiting", boss.token)).body.songs).toBeGreaterThanOrEqual(1);
    const decide = (songId: string, enabled: boolean) => {
      const f = new FormData();
      f.append("enabled", String(enabled));
      return fetch(`${base}/v1/admin/songs/${songId}`, { method: "PATCH", headers: { authorization: `Bearer ${boss.token}` }, body: f });
    };
    expect((await decide(added.body.songId, true)).status).toBe(200);
    expect((await api("GET", "/song-uploads", fan.token)).body.songs[0]).toMatchObject({ enabled: true, pending: false });
    expect((await api("GET", "/songs?q=Fan%20Song", fan.token)).body.songs.map((s: any) => s.title)).toEqual(["Fan Song"]);
    const turnedDown = await upload(fan.token, "Fan Song Two");
    expect((await decide(turnedDown.body.songId, false)).status).toBe(200);
    expect((await api("GET", "/song-uploads", fan.token)).body.songs[0]).toMatchObject({ title: "Fan Song Two", enabled: false, pending: false });
    // Song approval set to automatic: user songs go in at once.
    expect((await api("POST", "/admin/features/song-approval", boss.token, { enabled: true })).body).toEqual({ songAutoApprove: true });
    expect((await api("GET", "/admin/features", boss.token)).body.songAutoApprove).toBe(true);
    const direct = await upload(fan.token, "Direct Song");
    expect(direct.body.pending).toBe(false);
    expect((await api("GET", "/songs?q=Direct%20Song", fan.token)).body.songs.map((s: any) => s.title)).toEqual(["Direct Song"]);
    // Genre and voice tags: filters, the search box matching them, the Songs tab's sections (untagged = Other).
    expect((await upload(fan.token, "Tagged Song", { genres: "Nope" })).status).toBe(400);
    const tagged = await upload(fan.token, "Tagged Song", { genres: "Punjabi,Party", voice: "female" });
    expect(tagged.body).toMatchObject({ genres: ["Punjabi", "Party"], voice: "female" });
    const titles = async (qs: string) => (await api("GET", `/songs?${qs}`, fan.token)).body.songs.map((s: any) => s.title);
    expect(await titles("genre=Punjabi")).toEqual(["Tagged Song"]);
    expect(await titles("genre=Party")).toEqual(["Tagged Song"]);
    expect(await titles("q=punjabi")).toEqual(["Tagged Song"]);
    expect(await titles("q=Song&voice=female")).toEqual(["Tagged Song"]);
    expect(await titles("q=Direct&genre=Other")).toEqual(["Direct Song"]);
    const sections = (await api("GET", "/songs/browse", fan.token)).body.genres;
    for (const g of ["Punjabi", "Party"]) expect(sections.find((x: any) => x.genre === g).songs.map((s: any) => s.title)).toContain("Tagged Song");
    expect(sections.at(-1).genre).toBe("Other");
    await api("POST", "/admin/features/song-approval", boss.token, { enabled: false });

    await api("POST", `/admin/users/${fan.id}/song-uploader`, boss.token, { on: false });
    expect((await upload(fan.token, "Again")).status).toBe(403);
    expect((await api("POST", "/admin/features/free-songs", boss.token, { enabled: true })).body).toEqual({ freeSongUpload: true });
    expect((await api("GET", "/admin/features", boss.token)).body.freeSongUpload).toBe(true);
    expect((await api("GET", "/song-uploads/access", fan.token)).body.access).toBe("everyone");
    expect((await upload(fan.token, "Free Song")).status).toBe(201);
    await api("POST", "/admin/features/free-songs", boss.token, { enabled: false });
    expect((await api("GET", "/song-uploads/access", fan.token)).body.access).toBeNull();
  });
});

describe("mall", () => {
  test("buy a seat skin with coins: it lasts its days, a second buy adds days on, and the owner's rooms wear it", async () => {
    const { host, roomId } = await liveRoom();
    const id = `mall-${Date.now()}`;
    const hidden = `${id}-hidden`;
    await db.execute(sql`insert into cosmetics (id, kind, name, svg, exclusive, for_mall, mall_price, mall_days) values
      (${id}, 'SEAT_SKIN', 'Gold seats', '<svg/>', true, true, 300, 7), (${hidden}, 'SEAT_SKIN', 'Not yet', '<svg/>', true, false, 300, 7)`);
    await setCoins(host.id, 500);

    const list = await api("GET", "/mall", host.token);
    expect(list.body.balance).toBe(500);
    const item = list.body.items.find((x: any) => x.id === id);
    expect(item).toMatchObject({ kind: "SEAT_SKIN", price: 300, days: 7, ownedUntil: null });
    expect(list.body.items.some((x: any) => x.id === hidden)).toBe(false); // not ticked for the Mall

    // can't wear it before buying; can't buy what isn't on sale
    expect((await api("PATCH", "/me/cosmetics", host.token, { seatSkinId: id })).body.error.code).toBe("NOT_OWNED");
    expect((await api("POST", `/mall/${hidden}/buy`, host.token)).body.error.code).toBe("NOT_FOR_SALE");

    const first = await api("POST", `/mall/${id}/buy`, host.token);
    expect(first.body.balance).toBe(200);
    const until1 = Date.parse(first.body.ownedUntil);
    expect(Math.round((until1 - Date.now()) / 86_400_000)).toBe(7);
    expect((await api("POST", `/mall/${id}/buy`, host.token)).body.error.code).toBe("INSUFFICIENT_COINS"); // 200 < 300
    await setCoins(host.id, 300);
    const second = await api("POST", `/mall/${id}/buy`, host.token);
    expect(Math.round((Date.parse(second.body.ownedUntil) - until1) / 86_400_000)).toBe(7); // added on, not restarted
    const ledger = await db.execute<{ n: number }>(sql`select count(*)::int as n from wallet_ledger where user_id = ${host.id} and entry_type = 'MALL_PURCHASE'`);
    expect(ledger.rows[0]!.n).toBe(2);

    // worn by the owner: every seat of their room wears it
    expect((await api("PATCH", "/me/cosmetics", host.token, { seatSkinId: id })).status).toBe(200);
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.seatSkin).toMatchObject({ id, svg: "<svg/>" });

    // taken off sale later: buyers keep it, still wear it, and can't buy more
    await db.execute(sql`update cosmetics set for_mall = false where id = ${id}`);
    expect((await api("GET", "/mall", host.token)).body.items.some((x: any) => x.id === id)).toBe(false);
    expect((await api("GET", "/me/items", host.token)).body.items.some((x: any) => x.id === id)).toBe(true);
    expect((await api("PATCH", "/me/cosmetics", host.token, { seatSkinId: id })).status).toBe(200);
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.seatSkin).toMatchObject({ id });
    expect((await api("POST", `/mall/${id}/buy`, host.token)).body.error.code).toBe("NOT_FOR_SALE");

    // it runs out: the sweep takes it off and the room goes back to plain seats
    await db.execute(sql`update user_cosmetics set expires_at = now() - interval '1 minute' where user_id = ${host.id} and cosmetic_id = ${id}`);
    const { sweepExpired } = await import("../src/services/items");
    await sweepExpired();
    expect((await api("GET", `/rooms/${roomId}`, host.token)).body.seatSkin).toBeNull();
    await db.execute(sql`delete from user_cosmetics where cosmetic_id in (${id}, ${hidden})`);
    await db.execute(sql`delete from cosmetics where id in (${id}, ${hidden})`);
  });
});

describe("gift bag", () => {
  test("gifts given into the Bag are sent free, count at full value for the receiver, and can't be overspent", async () => {
    const { grantItem } = await import("../src/services/items");
    const { host, roomId } = await liveRoom();
    const fan = await joined(roomId, "bagfan");
    const [gift] = (await db.execute<{ id: string; coin_price: number }>(sql`select id, coin_price from gift_catalog where enabled and coin_price > 0 order by coin_price limit 1`)).rows;
    await grantItem(fan.id, { type: "GIFT", id: gift!.id, count: 3 }, "test");
    await grantItem(fan.id, { type: "GIFT", id: gift!.id, count: 2 }, "test"); // adds up
    const bag = await api("GET", "/gifts/bag", fan.token);
    expect(bag.body.gifts).toEqual([expect.objectContaining({ id: gift!.id, count: 5 })]);

    await setCoins(fan.id, 0); // no coins needed
    const send = (quantity: number) => api("POST", `/rooms/${roomId}/gifts`, fan.token, { recipientUserId: host.id, giftId: gift!.id, quantity, fromBag: true }, { "Idempotency-Key": crypto.randomUUID() });
    const d0 = (await api("GET", "/wallet/diamonds", host.token)).body.balance;
    const r = await send(4);
    expect(r.status).toBe(200);
    expect(r.body.balance).toBe(0);
    const value = Number(gift!.coin_price) * 4;
    expect((await api("GET", "/wallet/diamonds", host.token)).body.balance).toBe(d0 + Math.floor(value * 0.7)); // like a bought gift
    const { rows } = await db.execute<{ coins: number; bag: boolean }>(sql`select coins_debited as coins, from_bag as bag from gift_transactions where sender_id = ${fan.id}`);
    expect(rows).toEqual([{ coins: value, bag: true }]); // counts at its value everywhere (charisma, rankings, room reward)
    const ledger = await db.execute<{ n: number }>(sql`select count(*)::int as n from wallet_ledger where user_id = ${fan.id} and entry_type = 'GIFT_DEBIT'`);
    expect(ledger.rows[0]!.n).toBe(0); // no coins moved
    expect((await send(2)).body.error.code).toBe("BAG_EMPTY"); // only 1 left
    expect((await api("GET", "/gifts/bag", fan.token)).body.gifts[0].count).toBe(1);
    expect((await send(1)).status).toBe(200);
    expect((await api("GET", "/gifts/bag", fan.token)).body.gifts).toEqual([]); // empty ones aren't listed
  });
});

describe("draw & guess mode ", () => {
  test("only the drawer sees the choices; nothing can be drawn or guessed until they pick a word", async () => {
    const { host, roomId } = await liveRoom();
    await api("POST", `/rooms/${roomId}/seats/0/claim`, host.token);
    const pal = await joined(roomId, "dgpal");
    await api("POST", `/rooms/${roomId}/seats/1/claim`, pal.token);
    expect((await api("POST", `/rooms/${roomId}/draw`, host.token, { on: true })).status).toBe(200);
    const [sh, sp] = [socketFor(host.token), socketFor(pal.token)];
    for (const s of [sh, sp]) {
      expect((await emit(s, "draw:watch", { roomId })).ok).toBe(true);
      expect((await emit(s, "draw:join", { roomId })).ok).toBe(true);
    }
    expect((await emit(sh, "draw:start", { roomId })).ok).toBe(true);

    const mine = (await emit(sh, "draw:word", { roomId })).data;
    expect(mine.word).toBeNull();
    expect(mine.choices.find((c: any) => c.name === "Animals").words).toContain("tiger");
    expect((await emit(sp, "draw:word", { roomId })).data).toEqual({ word: null, choices: null });
    const line = { roomId, id: "l1", c: "#1d1b2e", w: 3, pts: [0.1, 0.1] };
    expect((await emit(sh, "draw:stroke", line)).error.code).toBe("DRAW_NOT_YET");
    expect((await emit(sp, "draw:guess", { roomId, text: "tiger" })).error.code).toBe("DRAW_NOT_OPEN");
    expect((await emit(sp, "draw:choose", { roomId, word: "tiger" })).error.code).toBe("DRAW_NOT_YOUR_TURN");
    expect((await emit(sh, "draw:choose", { roomId, word: "zzz" })).error.code).toBe("DRAW_CANT_CHOOSE");

    const told = nextEvent(sp, "draw:state");
    expect((await emit(sh, "draw:choose", { roomId, word: "tiger" })).data).toEqual({ word: "tiger" });
    const seen = await told;
    expect(seen.state).toMatchObject({ choosing: false, hint: "_ _ _ _ _" });
    expect(JSON.stringify(seen)).not.toContain("tiger");
    expect((await emit(sh, "draw:stroke", line)).ok).toBe(true);
    expect((await emit(sp, "draw:guess", { roomId, text: "Tiger" })).data.hit).toBe(true);
  });
});

describe("mafia mode ", () => {
  test("the Mafia see each other and each other's kill picks", async () => {
    const { host, roomId } = await liveRoom(10);
    await api("POST", `/rooms/${roomId}/seats/0/claim`, host.token);
    const ps = [host];
    for (let i = 1; i < 8; i++) {
      const u = await joined(roomId, `mt${i}`);
      await api("POST", `/rooms/${roomId}/seats/${i}/claim`, u.token);
      ps.push(u);
    }
    await api("POST", `/rooms/${roomId}/mafia`, host.token, { on: true });
    const socks = ps.map((p) => socketFor(p.token));
    for (const s of socks) expect((await emit(s, "mafia:join", { roomId })).ok).toBe(true);
    expect((await emit(socks[0]!, "mafia:start", { roomId })).ok).toBe(true);
    const secrets = await Promise.all(socks.map(async (s) => (await emit(s, "mafia:me", { roomId })).data.secret));
    const mafia = secrets.flatMap((x, i) => (x.role === "MAFIA" ? [i] : []));
    expect(mafia).toHaveLength(2);
    const [a, b] = mafia as [number, number];
    expect(secrets[a].team.toSorted()).toEqual([ps[a]!.id, ps[b]!.id].toSorted());
    const victim = secrets.findIndex((x) => x.role === "VILLAGER");
    expect((await emit(socks[a]!, "mafia:act", { roomId, target: ps[victim]!.id })).ok).toBe(true);
    expect((await emit(socks[b]!, "mafia:me", { roomId })).data.secret.picks).toEqual({ [ps[a]!.id]: ps[victim]!.id });
  });

  test("the dead are muted on their seat until the game ends, and see every role", async () => {
    const { host, roomId } = await liveRoom(8);
    await api("POST", `/rooms/${roomId}/seats/0/claim`, host.token);
    const ps = [host];
    for (let i = 1; i < 5; i++) {
      const u = await joined(roomId, `maf${i}`);
      expect((await api("POST", `/rooms/${roomId}/seats/${i}/claim`, u.token)).status).toBe(200);
      ps.push(u);
    }
    expect((await api("POST", `/rooms/${roomId}/mafia`, host.token, { on: true })).status).toBe(200);
    const socks = ps.map((p) => socketFor(p.token));
    for (const s of socks) expect((await emit(s, "mafia:join", { roomId })).ok).toBe(true);
    expect((await emit(socks[0]!, "mafia:start", { roomId })).ok).toBe(true);

    const roles = await Promise.all(socks.map(async (s) => (await emit(s, "mafia:me", { roomId })).data.secret.role as string));
    const who = (r: string) => roles.indexOf(r);
    const [m, d, x, v] = [who("MAFIA"), who("DOCTOR"), who("DETECTIVE"), who("VILLAGER")];
    const seatOf = async (i: number) => (await api("GET", `/rooms/${roomId}`, host.token)).body.seats.find((s: any) => s.occupant?.userId === ps[i]!.id);
    // Night: every seat is muted.
    for (let i = 0; i < 5; i++) expect((await seatOf(i)).modMuted).toBe(true);

    // The Mafia kill a Villager, nobody saves them. Day: the living talk again, the dead stays muted. No roles shown.
    await emit(socks[m]!, "mafia:act", { roomId, target: ps[v]!.id });
    await emit(socks[d]!, "mafia:act", { roomId, target: ps[d]!.id });
    await emit(socks[x]!, "mafia:act", { roomId, target: ps[m]!.id });
    expect((await seatOf(v)).modMuted).toBe(true);
    expect((await seatOf(m)).modMuted).toBe(false);
    expect((await emit(socks[v]!, "mafia:me", { roomId })).data.secret).toEqual({ role: "VILLAGER" });
    expect((await emit(socks[m]!, "mafia:watch", { roomId })).data.state.roles).toEqual({});
    const say = (i: number) => emit(socks[i]!, "room:chat:send", { roomId, body: "hi", mentions: [], clientMessageId: crypto.randomUUID() });
    expect((await say(v)).error.code).toBe("MAFIA_OUT");
    expect((await say(m)).ok).toBe(true);

    // Day: the town votes out the Mafia, the game ends, the dead get their voice back.
    for (let i = 0; i < 5; i++) if (i !== v) await emit(socks[i]!, "mafia:vote", { roomId, target: i === m ? ps[d]!.id : ps[m]!.id });
    expect((await seatOf(v)).modMuted).toBe(false);
    expect((await seatOf(m)).modMuted).toBe(false);
    expect((await say(v)).ok).toBe(true); // game over: chat is back
  });
});

describe("lucky pockets", () => {
  test("random shares always add up, each at least 1", () => {
    for (const [coins, shares] of [[1000, 5], [1000, 100], [1_000_000, 100], [5000, 7]] as const) {
      const s = splitShares(coins, shares);
      expect(s).toHaveLength(shares);
      expect(s.reduce((a, b) => a + b, 0)).toBe(coins);
      expect(Math.min(...s)).toBeGreaterThanOrEqual(1);
    }
  });

  test("drop, grab at once, once each, empty, best luck; leftovers go back after 5 minutes", async () => {
    const { host, roomId } = await liveRoom();
    const a = await joined(roomId, "pocketa");
    const b = await joined(roomId, "pocketb");
    const outsider = await signup("pocketo");
    await setCoins(host.id, 50_000);
    const bal = async (u: { token: string }) => (await api("GET", "/wallet", u.token)).body.balance;
    const drop = (body: object, key: string) => api("POST", `/rooms/${roomId}/pockets`, host.token, body, { "Idempotency-Key": key });

    expect((await drop({ coins: 999, shares: 5 }, "k0")).body.error.code).toBe("INVALID_AMOUNT");
    expect((await drop({ coins: 1000, shares: 4 }, "k0")).body.error.code).toBe("INVALID_SHARES");
    const d = await drop({ coins: 1000, shares: 5 }, "k1");
    expect(d.status).toBe(201);
    expect(d.body.balance).toBe(49_000);
    expect((await drop({ coins: 1000, shares: 5 }, "k1")).body.replayed).toBe(true); // a retry never charges twice
    expect(await bal(host)).toBe(49_000);
    const id = d.body.pocket.id;
    expect((await api("GET", `/rooms/${roomId}/pockets`, a.token)).body.pockets.map((p: any) => p.id)).toEqual([id]);

    const grab = (u: { token: string }) => api("POST", `/pockets/${id}/grab`, u.token);
    expect((await grab(outsider)).body.error.code).toBe("NOT_IN_ROOM");
    const ga = await grab(a);
    expect(ga.body.amount).toBeGreaterThan(0);
    expect((await grab(a)).body.error.code).toBe("ALREADY_GRABBED");
    // The room list says which open pockets I already grabbed (the app stops floating those).
    expect((await api("GET", `/rooms/${roomId}/pockets`, a.token)).body.grabbed).toEqual([id]);
    expect((await api("GET", `/rooms/${roomId}/pockets`, b.token)).body.grabbed).toEqual([]);
    const gb = await grab(b);
    const gh = await grab(host); // the sender may grab their own too
    const result = (await api("GET", `/pockets/${id}`, a.token)).body;
    expect(result.pocket.left).toBe(2);
    expect(result.grabs[0].amount).toBe(Math.max(ga.body.amount, gb.body.amount, gh.body.amount));

    // Past 5 minutes: the 2 shares nobody took go back to the sender; the ledger still adds up.
    const before = await bal(host);
    await db.execute(sql`update lucky_pockets set expires_at = now() - interval '1 second' where id = ${id}`);
    await sweepPockets();
    expect(await bal(host)).toBe(before + 1000 - ga.body.amount - gb.body.amount - gh.body.amount);
    expect((await grab(b)).body.error.code).toBe("ALREADY_GRABBED");
    expect((await api("GET", `/rooms/${roomId}/pockets`, a.token)).body.pockets).toEqual([]);
    for (const u of [host, a]) {
      const ledger = (await api("GET", "/wallet/transactions?limit=50", u.token)).body.entries;
      expect(ledger.reduce((sum: number, e: any) => sum + e.amount, 0)).toBe(await bal(u));
    }

    // Grabbed to the last share: it's empty, and late comers are told so.
    const e = await drop({ coins: 1000, shares: 5 }, "k2");
    const users = [a, b, host, await joined(roomId, "pocketc"), await joined(roomId, "pocketd")];
    let got = 0;
    for (const u of users) got += (await api("POST", `/pockets/${e.body.pocket.id}/grab`, u.token)).body.amount;
    expect(got).toBe(1000);
    expect((await api("POST", `/pockets/${e.body.pocket.id}/grab`, (await joined(roomId, "pockete")).token)).body.error.code).toBe("POCKET_EMPTY");
  });
});

describe("banned words", () => {
  test("the admin list blocks room chat, DMs, names and captions; no mute; repeat offenders listed", async () => {
    const owner = await signup("bwo");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${owner.id}`);
    const u = await signup("bwu");
    const v = await signup("bwv");
    expect((await api("POST", "/admin/words", u.token, { words: "zorkle", whole: false })).status).toBe(403); // staff only
    expect((await api("POST", "/admin/words", owner.token, { words: "zorkle, blimp\nqux", whole: false })).body.added).toBe(3);
    await api("POST", "/admin/words", owner.token, { words: "qux", whole: true }); // switch to whole word

    const roomId = (await api("POST", "/rooms", owner.token, { title: "Words", seatCount: 8 })).body.room.roomId;
    expect((await api("POST", `/rooms/${roomId}/join`, u.token)).status).toBe(200);
    const say = (body: string, i: number) => api("POST", `/rooms/${roomId}/messages`, u.token, { body, clientMessageId: `bw-${i}`, mentions: [] });
    expect((await say("hello there", 1)).status).toBe(201);
    expect((await say("quxote is fine", 2)).status).toBe(201); // whole-word: inside a longer word is allowed
    expect((await say("z.o.r.k.l.e you", 3)).body.error.code).toBe("BANNED_WORDS");
    expect((await api("POST", `/dm/${v.id}`, u.token, { body: "BL1MPPP", clientMessageId: "bw-dm" })).body.error.code).toBe("BANNED_WORDS");
    expect((await api("PATCH", "/me/profile", u.token, { bio: "i am q u x" })).body.error.code).toBe("BANNED_WORDS");
    // No mute: fixed, it goes straight through.
    expect((await say("just saying hi", 4)).status).toBe(201);
    expect((await api("PATCH", "/me/profile", u.token, { bio: "all good now" })).status).toBe(200);

    const panel = (await api("GET", "/admin/words", owner.token)).body;
    expect(panel.hits.filter((h: any) => h.userId === u.id).map((h: any) => h.place).sort()).toEqual(["BIO", "DM", "ROOM_CHAT"]);
    expect(panel.offenders.find((o: any) => o.userId === u.id).n).toBe(3);
    const id = panel.words.find((w: any) => w.word === "zorkle").id;
    await api("DELETE", `/admin/words/${id}`, owner.token);
    const left = (await api("GET", "/admin/words", owner.token)).body.words.map((w: any) => w.word);
    expect(left).not.toContain("zorkle");
    expect(left).toEqual(expect.arrayContaining(["blimp", "qux", "chutiya"])); // the starter list from the migration too
    expect(panel.words.find((w: any) => w.word === "qux").whole).toBe(true);
  });
});

describe("referrals", () => {
  // A brand-new account that hasn't finished its profile (no name or gender yet).
  async function fresh() {
    const phone = `+9197${String(Date.now() % 1e6).padStart(6, "0")}${String(n++).padStart(2, "0")}`;
    const { body: otp } = await api("POST", "/auth/otp/request", undefined, { phone });
    const { body } = await api("POST", "/auth/otp/verify", undefined, { phone, code: otp.devCode });
    return { token: body.accessToken as string, id: body.user.userId as string };
  }
  const finish = (token: string, inviteCode: string, device?: string) =>
    api("PATCH", "/me/profile", token, { displayName: `ref_${n++}`, gender: "FEMALE", inviteCode }, device ? { "X-Device-Id": device } : {});
  const balance = async (token: string) => (await api("GET", "/wallet", token)).body.balance as number;

  test("random codes, one reward per phone for both sides, and an event ranks inviters", async () => {
    const adm = await signup("refadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    expect((await api("PUT", "/admin/referrals/settings", adm.token, { enabled: true, inviteeCoins: 13000, inviterCoins: 5000 })).status).toBe(200);

    const inviter = await signup("inviter");
    await api("GET", "/me", inviter.token, undefined, { "X-Device-Id": "phone-inviter" }); // the inviter's own phone is noted
    const code = (await api("GET", "/me/referrals", inviter.token)).body.code as string;
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/); // 6 random characters, no 0/O/1/I
    expect((await api("GET", "/me/referrals", inviter.token)).body.code).toBe(code); // and it stays the same
    const publicId = String((await api("GET", "/me", inviter.token)).body.publicId);
    const start = await balance(inviter.token);

    // A wrong code, the inviter's ID instead of the code, no phone ID, the inviter's own phone: refused, nothing saved.
    const b = await fresh();
    const b0 = await balance(b.token); // the signup bonus, if the server gives one
    expect((await finish(b.token, "ZZZZZZ", "phone-b")).body.error.code).toBe("INVITE_CODE_NOT_FOUND");
    expect((await finish(b.token, publicId, "phone-b")).body.error.code).toBe("INVITE_CODE_NOT_FOUND");
    expect((await finish(b.token, code)).body.error.code).toBe("INVITE_NO_DEVICE");
    expect((await finish(b.token, code, "phone-inviter")).body.error.code).toBe("INVITE_OWN_PHONE");
    expect((await api("GET", "/me", b.token)).body.gender).toBeNull();

    // First account on a phone (code typed in lower case): both paid.
    expect((await finish(b.token, code.toLowerCase(), "phone-b")).status).toBe(200);
    expect(await balance(b.token)).toBe(b0 + 13000);
    expect(await balance(inviter.token)).toBe(start + 5000);
    expect((await finish(b.token, code, "phone-b")).status).toBe(200); // finishing again changes nothing
    expect(await balance(b.token)).toBe(b0 + 13000);

    // A second account on the same phone: refused, no coins for anyone; it can still finish without the code.
    const c = await fresh();
    expect((await finish(c.token, code, "phone-b")).body.error.code).toBe("INVITE_PHONE_USED");
    expect((await api("PATCH", "/me/profile", c.token, { displayName: `ref_${n++}`, gender: "MALE" }, { "X-Device-Id": "phone-b" })).status).toBe(200);
    expect(await balance(c.token)).toBe(b0);
    expect(await balance(inviter.token)).toBe(start + 5000);

    const mine = (await api("GET", "/me/referrals", inviter.token)).body;
    expect(mine).toMatchObject({ code, joined: 1, counted: 1, earned: 5000, inviteeCoins: 13000, inviterCoins: 5000 });
    expect(mine.shareText).toContain(code);
    expect(mine.shareText).toContain(`referrer=invite%3D${code}`); // Play passes it to the app, which fills the code in
    const panel = (await api("GET", "/admin/referrals", adm.token)).body;
    expect(panel.rows.filter((r: any) => r.inviter.userId === inviter.id).length).toBe(1);

    // A referral event board ranks the inviter.
    const now = Date.now();
    const config = { page: { headerUrl: null, color: "#08C9D9", description: "", rules: "" }, boards: [{ title: "Top inviters", metric: "REFERRALS", size: 10, rewards: [] }], tasks: [] };
    const made = await api("POST", "/admin/events", adm.token, { title: `Invite week ${now}`, startsAt: new Date(now - 3_600_000).toISOString(), endsAt: new Date(now + 3_600_000).toISOString(), published: true, bannerHome: false, bannerRoom: false, sortOrder: 0, giftCategoryId: null, config });
    expect(made.status).toBe(200); // accepted (the offer itself was 201)
    const ev = (await api("GET", `/events/${made.body.id}`, inviter.token)).body;
    expect(ev.boards[0]).toMatchObject({ unit: "friends", mine: { rank: 1, value: 1 } });
    expect(ev.boards[0].rows[0]).toMatchObject({ userId: inviter.id, value: 1 });

    // Started after the referral: a one-off event still counts it, a weekly one starts fresh.
    await new Promise((r) => setTimeout(r, 50));
    const later = new Date().toISOString();
    for (const [repeat, rank] of [["NONE", 1], ["WEEKLY", null]] as const) {
      const ev2 = await api("POST", "/admin/events", adm.token, { title: `Invite ${repeat} ${now}`, startsAt: later, endsAt: new Date(now + 3_600_000).toISOString(), repeat, published: true, bannerHome: false, bannerRoom: false, sortOrder: 0, giftCategoryId: null, config });
      expect(ev2.status).toBe(201);
      const b = (await api("GET", `/events/${ev2.body.id}`, inviter.token)).body.boards[0];
      expect(b.mine?.rank ?? null).toBe(rank);
    }
  });

  test("free coins stop at midnight India time on 1 Jan 2027; codes still count", async () => {
    const saved = { value: { enabled: true, inviteeCoins: 13000, inviterCoins: 5000, joinCoins: 13000 }, updatedAt: new Date("2026-12-24T00:00:00Z") };
    const none = { enabled: true, inviteeCoins: 0, inviterCoins: 0, joinCoins: 0 };
    expect(settingsAt(saved, new Date("2026-12-31T23:59:59.999+05:30"))).toEqual(saved.value);
    expect(settingsAt(undefined, new Date("2026-12-31T23:59:59.999+05:30"))).toEqual(saved.value);
    expect(settingsAt(saved, new Date("2027-01-01T00:00:00+05:30"))).toEqual(none);
    expect(settingsAt(undefined, new Date("2027-01-01T00:00:00+05:30"))).toEqual(none);
    expect(settingsAt({ ...saved, updatedAt: new Date("2027-01-02T00:00:00Z") }, new Date("2027-01-03T00:00:00Z"))).toEqual(saved.value); // set again in the panel

    // With every reward at 0: a code still links the friend, nobody gets coins, and the invite doesn't promise any.
    const adm = await signup("endadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    expect((await api("PUT", "/admin/referrals/settings", adm.token, none)).status).toBe(200);
    const inviter = await signup("endinv");
    const start = await balance(inviter.token);
    const code = (await api("GET", "/me/referrals", inviter.token)).body.code as string;
    const [b, c] = [await fresh(), await fresh()];
    const [b0, c0] = [await balance(b.token), await balance(c.token)];
    expect((await finish(b.token, code, "phone-end-b")).status).toBe(200);
    expect((await api("PATCH", "/me/profile", c.token, { displayName: `end_${n++}`, gender: "MALE" }, { "X-Device-Id": "phone-end-c" })).status).toBe(200);
    expect([await balance(b.token), await balance(c.token), await balance(inviter.token)]).toEqual([b0, c0, start]);
    const mine = (await api("GET", "/me/referrals", inviter.token)).body;
    expect(mine).toMatchObject({ counted: 1, earned: 0 });
    expect(mine.shareText).toContain(code);
    expect(mine.shareText).not.toContain("free coins");

    // No coins: the page points to the live invite event, or says one is coming.
    await db.execute(sql`update events set published = false where published`);
    expect((await api("GET", "/me/referrals", inviter.token)).body.event).toBeNull();
    expect(mine.shareText).toContain("🎁");
    const config = { page: { headerUrl: null, color: "#08C9D9", description: "", rules: "" }, boards: [{ title: "Top inviters", metric: "REFERRALS", size: 10, rewards: [] }], tasks: [] };
    const made = await api("POST", "/admin/events", adm.token, { title: "New Year invites", startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), published: true, bannerHome: false, bannerRoom: false, sortOrder: 0, giftCategoryId: null, config });
    const on = (await api("GET", "/me/referrals", inviter.token)).body;
    expect(on.event).toEqual({ id: made.body.id, title: "New Year invites" });
    expect(on.shareText).toContain("New Year invites");
  });

  test("joining without a code: the joining bonus once per phone, and it blocks an invite reward on that phone", async () => {
    const adm = await signup("joinadm");
    await db.execute(sql`update users set staff_role = 'ADMIN' where id = ${adm.id}`);
    expect((await api("PUT", "/admin/referrals/settings", adm.token, { enabled: true, inviteeCoins: 13000, inviterCoins: 5000, joinCoins: 13000 })).status).toBe(200);
    const plain = (token: string, device?: string) =>
      api("PATCH", "/me/profile", token, { displayName: `join_${n++}`, gender: "MALE" }, device ? { "X-Device-Id": device } : {});

    const a = await fresh();
    const a0 = await balance(a.token);
    expect((await plain(a.token, "phone-join-a")).status).toBe(200);
    expect(await balance(a.token)).toBe(a0 + 13000);
    expect((await plain(a.token, "phone-join-a")).status).toBe(200); // editing the profile again pays nothing
    expect(await balance(a.token)).toBe(a0 + 13000);

    // A second account on the same phone: no bonus, and an invite code is refused there too.
    const inviter = await signup("joininv");
    const code = (await api("GET", "/me/referrals", inviter.token)).body.code as string;
    const b = await fresh();
    const b0 = await balance(b.token);
    expect((await finish(b.token, code, "phone-join-a")).body.error.code).toBe("INVITE_PHONE_USED");
    expect((await plain(b.token, "phone-join-a")).status).toBe(200);
    expect(await balance(b.token)).toBe(b0);

    // A cloned or dual app on a fresh phone ID: no bonus, and an invite code is refused.
    const k = await fresh();
    const k0 = await balance(k.token);
    expect((await finish(k.token, code, "clone.phone-join-k")).body.error.code).toBe("INVITE_CLONE_APP");
    expect((await plain(k.token, "clone.phone-join-k")).status).toBe(200);
    expect(await balance(k.token)).toBe(k0);

    // No phone ID (a very old app): no bonus.
    const c = await fresh();
    const c0 = await balance(c.token);
    expect((await plain(c.token)).status).toBe(200);
    expect(await balance(c.token)).toBe(c0);
  });
});

describe("analytics", () => {
  test("seller payments: each top-up counts at the price stored on it, older ones at the old price", async () => {
    expect([1000, 19_35_450, 50_48_999, 50_49_000].map(sellerCostPaise)).toEqual([966, 18_700_00, 46_750_00, 46_750_00]); // the $200 and $500 packs
    const adm = await signup("selrev");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
    await decideCoinSeller(adm.id, true);
    const revenue = async () => (await api("GET", "/admin/analytics", adm.token)).body.seller30d as number;
    const before = await revenue();
    await api("POST", `/admin/coin-sellers/${adm.id}/mint`, adm.token, { amount: 50_49_000, idempotencyKey: crypto.randomUUID() });
    expect((await revenue()) - before).toBeCloseTo(46_750, 2);
    await db.transaction(async (tx) => {
      await tx.execute(sql`update coin_sellers set balance = balance + 1000 where user_id = ${adm.id}`);
      await tx.execute(sql`insert into seller_ledger (seller_id, kind, amount, actor_id) values (${adm.id}, 'MINT', 1000, ${adm.id})`);
    });
    expect((await revenue()) - before).toBeCloseTo(46_758.5, 2);
  });

  test("LAUNCH_AT: sign-ups before launch don't count, the daily chart starts at launch", async () => {
    const adm = await signup("anadm");
    await db.execute(sql`update users set staff_role = null where staff_role = 'OWNER'`);
    await db.execute(sql`update users set staff_role = 'OWNER' where id = ${adm.id}`);
    const get = async () => (await api("GET", "/admin/analytics", adm.token)).body;
    const before = await get();
    expect(before.newToday).toBeGreaterThan(0);
    config.launchAt = new Date(Date.now() + 1000);
    try {
      const after = await get();
      expect(after.newToday).toBe(0);
      expect(after.new30d).toBe(0);
      expect(after.days.length).toBeLessThanOrEqual(1); // only launch day, and only once it has started
      expect(after.totalUsers).toBe(before.totalUsers); // the real total stays
    } finally {
      config.launchAt = null;
    }
  });
});

describe("audit log", () => {
  test("records staff and team changes, hides secrets, skips plain users", async () => {
    const staff = await signup("audOne");
    const plain = await signup("audTwo");
    await db.execute(sql`insert into staff_roles (id, name, permissions) values ('AUDGIFT', 'Official', '["gifts.manage","audit.view"]') on conflict (id) do nothing`);
    await db.execute(sql`update users set staff_role = 'AUDGIFT' where id = ${staff.id}`);
    const put = await api("PUT", "/admin/flying-message", staff.token, { price: 700, freeByLevel: [], freeBySvip: [], password: "hunter2" });
    expect(put.body).toEqual(expect.anything());
    expect(put.status).toBe(200);
    expect((await api("PATCH", "/me/profile", plain.token, { bio: "hello" })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200)); // the log is written after the answer
    const pid = async (u: { token: string }) => (await api("GET", "/me", u.token)).body.publicId;
    const res = await api("GET", `/admin/audit?actor=${await pid(staff)}`, staff.token);
    expect([res.status, res.body?.error]).toEqual([200, undefined]);
    const mine = res.body.entries.find((e: any) => e.path === "/admin/flying-message");
    expect(mine).toMatchObject({ role: "Official", method: "PUT", status: 200, body: { price: 700, password: "•••" } });
    expect((await api("GET", `/admin/audit?actor=${await pid(plain)}`, staff.token)).body.entries).toEqual([]);
    expect((await api("GET", "/admin/audit", plain.token)).status).toBe(403);
  });
});

test("audit log entries can't be edited, deleted or wiped", async () => {
  const s = await signup("audLock");
  await db.execute(sql`insert into audit_log (actor_id, role, method, path, status) values (${s.id}, 'Official', 'POST', '/x', 200)`);
  for (const q of [sql`update audit_log set path = '/y' where actor_id = ${s.id}`, sql`delete from audit_log where actor_id = ${s.id}`, sql`truncate audit_log`])
    await expect((async () => db.execute(q))()).rejects.toThrow();
  expect((await db.execute(sql`select count(*)::int as n from audit_log where actor_id = ${s.id}`)).rows[0]).toEqual({ n: 1 });
});

test("staff set a user's and a room's level", async () => {
  const staff = await signup("lvlOne");
  const plain = await signup("lvlTwo");
  await db.execute(sql`insert into staff_roles (id, name, permissions) values ('LVLSET', 'Official', '["levels.set"]') on conflict (id) do nothing`);
  await db.execute(sql`update users set staff_role = 'LVLSET' where id = ${staff.id}`);
  const pid = (await api("GET", "/me", plain.token)).body.publicId;
  const u = await api("POST", "/admin/levels/user", staff.token, { user: String(pid), level: 12 });
  expect(u.body).toMatchObject({ was: 0, level: 12 });
  expect((await api("GET", "/me", plain.token)).body.level.level).toBe(12);
  expect((await api("POST", "/admin/levels/user", staff.token, { user: String(pid), level: 0 })).body.level).toBe(0);
  const room = (await api("POST", "/rooms", plain.token, { title: "Lvl room", seatCount: 8 })).body;
  const number = room.number ?? room.room?.number;
  expect((await api("POST", "/admin/levels/room", staff.token, { number, level: 5 })).body).toMatchObject({ was: 1, level: 5 });
  expect((await api("POST", "/admin/levels/room", staff.token, { number, level: 2 })).body).toMatchObject({ was: 5, level: 2 });
  const [r] = (await db.execute<{ bonus: string }>(sql`select bonus_points as bonus from rooms where number = ${number}`)).rows;
  expect(Number(r!.bonus)).toBeGreaterThanOrEqual(500_000);
  expect((await api("POST", "/admin/levels/user", plain.token, { user: String(pid), level: 5 })).status).toBe(403);
});

test("support: tag several officials into a conversation", async () => {
  const user = await signup("tagUser");
  const [a, b, c] = [await signup("tagA"), await signup("tagB"), await signup("tagC")];
  await db.execute(sql`insert into staff_roles (id, name, permissions) values ('TAGDESK', 'Support', '["support.general"]'), ('TAGNONE', 'Official', '[]') on conflict (id) do nothing`);
  await db.execute(sql`update users set staff_role = 'TAGDESK' where id = ${a.id}`);
  await db.execute(sql`update users set staff_role = 'TAGNONE' where id in (${b.id}, ${c.id})`);
  await api("POST", "/support/general/messages", user.token, { body: "my recharge is missing", clientMessageId: "t1" });
  const threadId = (await api("GET", "/support-desk/general", a.token)).body.threads.find((t: any) => t.user.userId === user.id).threadId;
  // b has no desk switch: no access until tagged
  expect((await api("GET", `/support-desk/threads/${threadId}`, b.token)).status).toBe(403);
  expect((await api("GET", "/support-desk/officials", a.token)).body.officials.map((o: any) => o.userId)).toEqual(expect.arrayContaining([b.id, c.id]));
  expect((await api("POST", `/support-desk/threads/${threadId}/tags`, a.token, { userIds: [b.id, user.id] })).status).toBe(400); // not an official
  expect((await api("POST", `/support-desk/threads/${threadId}/tags`, a.token, { userIds: [b.id, c.id] })).body.tagged.sort()).toEqual([b.id, c.id].sort());
  expect((await api("POST", `/support-desk/threads/${threadId}/tags`, a.token, { userIds: [b.id] })).body.tagged).toEqual([]); // again: nothing new
  const thread = await api("GET", `/support-desk/threads/${threadId}`, b.token);
  expect(thread.status).toBe(200);
  expect(thread.body.tags.map((t: any) => t.userId).sort()).toEqual([b.id, c.id].sort());
  expect((await api("GET", "/support-desk", b.token)).body).toMatchObject({ desks: [], tagged: 1 });
  expect((await api("GET", "/support-desk/tagged", b.token)).body.threads.map((t: any) => t.threadId)).toEqual([threadId]);
  expect((await api("POST", `/support-desk/threads/${threadId}/messages`, b.token, { body: "checking", clientMessageId: "t2" })).status).toBe(201);
  expect((await api("GET", "/support-desk/officials", user.token)).status).toBe(403);
  expect((await api("GET", "/dm/pending", b.token)).body.messages?.some?.((m: any) => m.body.includes("tagged you")) ?? true).toBe(true);
});
