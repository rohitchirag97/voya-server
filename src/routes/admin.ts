import { asc, eq, ilike, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { offer } from "../services/roleOffers";
import { z } from "zod";
import { db } from "../db";
import { coinSellers, rooms, songs, teamMembers, users, walletAccounts, withdrawals, SPECIAL_ID_STYLES } from "../db/schema";
import { PERMISSIONS, type Permission } from "../lib/permissions";
import { decideSpecialId, deductFromUser, listItems, ownedByUsers, specialIdRequests, specialIdWaitingCount } from "../services/items";
import { assignRole, createRole, deleteRole, listRoles, permissionsOf, requireAnyStaff, requirePerm, updateRole } from "../services/roles";
import { io, userChannel } from "../io";
import { json, requireAuth, schemas, type Env } from "../http";
import * as chat from "../services/chat";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import * as agencies from "../services/agencies";
import * as cash from "../services/cash";
import { analytics } from "../services/analytics";
import { gameProfit, profitQuery } from "../services/gameProfit";
import * as audit from "../services/audit";
import * as flying from "../services/flying";
import * as referrals from "../services/referrals";
import { sweepLives } from "../services/live";
import { purchases, purchasesCsv, purchasesQuery } from "../services/purchases";
import { freeSongsOn, gameLevelLockOn, gamesOn, liveOn, setFreeSongsOn, setGameLevelLock, setGamesOn, setLiveOn, setSongsAutoApproveOn, songsAutoApproveOn } from "../services/flags";
import { coinLedger, coinLedgerCsv, ledgerQuery } from "../services/coinAudit";
import * as giftAdmin from "../services/giftAdmin";
import * as songAdmin from "../services/songs";
import * as salaries from "../services/salaries";
import { findUserByRef } from "../services/auth";
import { roomLevelOf, userSummary } from "../services/rooms";
import { levelOf, maxLevel, xpToReach } from "../lib/levels";
import { ROOM_LEVELS } from "../lib/roomLevels";
import { store } from "./posts";
import { decideCoinSeller, listSellers, mint } from "../services/sellers";
import { setOfficialId, setSpecialId } from "../services/specialIds";
import { createVTag, deleteVTag, listVTags, orderVTags, setVTagOrder, updateVTag } from "../services/vTags";
import { allCountries, createCountry, setCountry, updateCountry } from "../services/countries";
import * as words from "../services/wordFilter";

// Staff console API. OWNER and ADMIN get in; only the OWNER changes staff roles.
export const admin = new Hono<Env>();
admin.use("/admin/*", requireAuth, requireAnyStaff); // and each route needs its own switch

// Search by profile ID, special ID, phone, Google email, or the start of a display name.
admin.get("/admin/users", requirePerm("users.view"), async (c) => {
  const q = z.string().trim().min(1).max(40).parse(c.req.query("q"));
  const digits = q.replace(/[\s-]/g, "");
  const byId = [
    eq(users.specialId, q.toUpperCase()),
    ...(/^(\d{3,4}|\d{9})$/.test(q) ? [eq(users.publicId, Number(q))] : []),
    // Phone as +E.164 or a 10-digit Indian number; email exactly (any case).
    ...(/^\+?\d{10,15}$/.test(digits) ? [eq(users.phone, digits.length === 10 ? `+91${digits}` : digits.startsWith("+") ? digits : `+${digits}`)] : []),
    ...(q.includes("@") ? [eq(sql`lower(${users.email})`, q.toLowerCase())] : []),
  ];
  const rows = await db
    .select({
      ...userSummary,
      publicId: users.publicId,
      specialId: users.specialId,
      phone: users.phone,
      email: users.email,
      googleLinked: sql<boolean>`${users.googleSub} is not null`,
      vTags: users.vTags,
      country: users.country,
      songUploader: users.songUploader,
      status: users.status,
      bannedUntil: users.bannedUntil,
      banReason: users.banReason,
      coins: walletAccounts.balance,
      seller: { status: coinSellers.status, balance: coinSellers.balance, parentId: coinSellers.parentId },
    })
    .from(users)
    .leftJoin(walletAccounts, eq(walletAccounts.userId, users.id))
    .leftJoin(coinSellers, eq(coinSellers.userId, users.id))
    .where(or(...byId, ilike(users.displayName, `${q.replace(/[\\%_]/g, "\\$&")}%`)))
    .orderBy(sql`lower(${users.displayName})`)
    .limit(20);
  const owned = await ownedByUsers(rows.map((r) => r.userId));
  return c.json({ users: rows.map((r) => ({ ...r, ...owned.get(r.userId) })) });
});

// Take back coins and/or one badge or item (e.g. sent by mistake), with a reason; rules in services/items.ts deductFromUser.
admin.post("/admin/users/:userId/deduct", requirePerm("users.deduct"), async (c) => {
  const b = await json(c, z.object({
    coins: z.number().int().min(0).max(2_000_000_000).default(0),
    badgeId: z.string().max(64).nullable().default(null),
    cosmeticId: z.string().max(64).nullable().default(null),
    reason: z.string().trim().min(3).max(300),
  }));
  rateLimit(`deduct:${c.get("user").id}`, 30, 60_000);
  return c.json(await deductFromUser(c.get("user"), schemas.uuid.parse(c.req.param("userId")), b));
});

// Set levels: a user's level sets their level points (xp) to the start of that level; later recharges add on from there.
// A room's level moves its bonus points so earned + bonus = the start of that level (bonus can go below 0 to lower it).
admin.post("/admin/levels/user", requirePerm("levels.set"), async (c) => {
  const b = await json(c, z.object({ user: z.string().trim().min(1).max(40), level: z.number().int().min(0).max(maxLevel()) }));
  const u = await findUserByRef(b.user);
  if (!u) throw new AppError("NOT_FOUND", 404, "No user with that ID");
  await db.update(users).set({ xp: xpToReach(b.level) }).where(eq(users.id, u.id));
  return c.json({ displayName: u.displayName, publicId: u.publicId, was: levelOf(u.xp), level: b.level });
});
admin.post("/admin/levels/room", requirePerm("levels.set"), async (c) => {
  const b = await json(c, z.object({ number: z.number().int().positive(), level: z.number().int().min(1).max(ROOM_LEVELS.length) }));
  const [room] = await db.select().from(rooms).where(eq(rooms.number, b.number));
  if (!room) throw new AppError("NOT_FOUND", 404, "No room with that number");
  const was = await roomLevelOf(room);
  const earned = was.points - room.bonusPoints;
  await db.update(rooms).set({ bonusPoints: ROOM_LEVELS[b.level - 1]!.points - earned }).where(eq(rooms.id, room.id));
  return c.json({ title: room.title, number: room.number, was: was.level, level: b.level });
});

// Give, change or remove (null) someone's staff role; the rules are in services/roles.ts assignRole. Role "OWNER" hands
// ownership over (owner only): the current owner becomes an Admin.
admin.post("/admin/users/:userId/staff-role", requirePerm("roles.assign"), async (c) => {
  const { role } = await json(c, z.object({ role: z.string().max(40).nullable() }));
  return c.json(await assignRole(c.get("user"), schemas.uuid.parse(c.req.param("userId")), role));
});

// Roles: every role with its switches, look and member count, plus the list of switches to pick from.
const roleBody = z.object({
  name: z.string().trim().min(1).max(30),
  color: z.string(),
  permissions: z.array(z.string().max(40)).max(PERMISSIONS.length),
  showTag: z.boolean(),
  badgeId: z.string().max(64).nullable(),
  frameId: z.string().max(64).nullable(),
});
admin.get("/admin/roles", requirePerm("roles.assign"), async (c) =>
  c.json({ roles: await listRoles(), permissions: PERMISSIONS, items: (await listItems()).filter((i) => i.kind === "BADGE" || i.kind === "AVATAR_FRAME") }),
);
admin.post("/admin/roles", requirePerm("roles.manage"), async (c) => c.json(await createRole(c.get("user"), await json(c, roleBody)), 201));
admin.patch("/admin/roles/:id", requirePerm("roles.manage"), async (c) => {
  await updateRole(c.get("user"), c.req.param("id").slice(0, 40), await json(c, roleBody));
  return c.json({ ok: true });
});
admin.delete("/admin/roles/:id", requirePerm("roles.manage"), async (c) => c.json(await deleteRole(c.get("user"), c.req.param("id").slice(0, 40))));

// Ban for a while or for good, with a reason. An open app is told at once (it signs out and shows until when) and its
// live connections drop; every later request is refused with the same details (see assertNotBanned), so a phone
// that was offline finds out on its next request. Sessions are kept, so when the ban ends they're simply back.
// Staff can't be banned here (change their role first); nobody bans themselves.
const BAN_LENGTHS = { "24h": 86_400_000, "3d": 3 * 86_400_000, "7d": 7 * 86_400_000, "1m": 30 * 86_400_000, "1y": 365 * 86_400_000, life: null } as const;
admin.post("/admin/users/:userId/ban", requirePerm("users.ban"), async (c) => {
  const me = c.get("user");
  const targetId = schemas.uuid.parse(c.req.param("userId"));
  const { duration, reason } = await json(c, z.object({ duration: z.enum(Object.keys(BAN_LENGTHS) as [keyof typeof BAN_LENGTHS]), reason: z.string().trim().min(3).max(300) }));
  if (targetId === me.id) throw new AppError("CANNOT_BAN_SELF", 400, "You can't ban yourself");
  const [target] = await db.select({ staffRole: users.staffRole }).from(users).where(eq(users.id, targetId));
  if (!target) throw new AppError("USER_NOT_FOUND", 404);
  if (target.staffRole) throw new AppError("CANNOT_BAN_STAFF", 400, "Remove their staff role before banning them");
  const ms = BAN_LENGTHS[duration];
  const bannedUntil = ms === null ? null : new Date(Date.now() + ms);
  await db.update(users).set({ status: "BANNED", bannedUntil, banReason: reason, updatedAt: new Date() }).where(eq(users.id, targetId));
  io.to(userChannel(targetId)).emit("account:banned", { until: bannedUntil?.toISOString() ?? null, reason });
  setTimeout(() => io.in(userChannel(targetId)).disconnectSockets(true), 500); // after the notice lands; frees their seat at once
  return c.json({ userId: targetId, status: "BANNED", bannedUntil, banReason: reason });
});

admin.post("/admin/users/:userId/unban", requirePerm("users.ban"), async (c) => {
  const targetId = schemas.uuid.parse(c.req.param("userId"));
  const [was] = await db.select({ reason: users.banReason }).from(users).where(eq(users.id, targetId));
  // A self-deleted account has no name, phone or Google login left: unbanning it would only leave an empty account.
  if (was?.reason === "Account deleted") throw new AppError("ACCOUNT_DELETED", 409, "This user deleted their account; it can't be restored");
  const [u] = await db
    .update(users)
    .set({ status: "ACTIVE", bannedUntil: null, banReason: null, updatedAt: new Date() })
    .where(eq(users.id, targetId))
    .returning({ userId: users.id, status: users.status });
  if (!u) throw new AppError("USER_NOT_FOUND", 404);
  return c.json(u);
});

// Give a special ID (4-6 letters/digits, stored uppercase) or remove it (null).
admin.post("/admin/users/:userId/special-id", requirePerm("users.specialId"), async (c) => {
  const { specialId, style } = await json(c, z.object({ specialId: z.string().trim().nullable(), style: z.enum(SPECIAL_ID_STYLES).optional() }));
  const u = await setSpecialId(schemas.uuid.parse(c.req.param("userId")), specialId || null, style);
  return c.json({ userId: u.id, specialId: u.specialId, specialIdStyle: u.specialIdStyle });
});

// V tags (verification marks): any of the types below; an empty list takes them all off.
admin.post("/admin/users/:userId/v-tags", requirePerm("users.vTag"), async (c) => {
  const { vTags: picked } = await json(c, z.object({ vTags: z.array(z.string().max(40)).max(20) }));
  const tags = await orderVTags(picked);
  const [u] = await db.update(users).set({ vTags: tags, updatedAt: new Date() }).where(eq(users.id, schemas.uuid.parse(c.req.param("userId")))).returning({ userId: users.id, vTags: users.vTags });
  if (!u) throw new AppError("USER_NOT_FOUND", 404);
  return c.json(u);
});

// V tag types: a name and a colour each (the V itself is always white).
const vTagBody = z.object({ label: z.string().trim().min(1).max(30), color: z.string().max(7), description: z.string().trim().max(300).default(""), sortOrder: z.number().int().min(0).max(9999).optional() }); // sortOrder: rank, lowest first
admin.get("/admin/v-tags", requirePerm("users.vTag"), async (c) =>
  c.json({
    vTags: await listVTags(),
    holders: await db.select({ userId: users.id, publicId: users.publicId, displayName: users.displayName, vTags: users.vTags }).from(users).where(sql`cardinality(${users.vTags}) > 0`).orderBy(asc(users.displayName)),
  }),
);
admin.post("/admin/v-tags", requirePerm("vTags.manage"), async (c) => c.json(await createVTag(await json(c, vTagBody)), 201));
admin.put("/admin/v-tags/order", requirePerm("vTags.manage"), async (c) => c.json(await setVTagOrder((await json(c, z.object({ ids: z.array(z.string().max(40)).max(200) }))).ids)));
admin.patch("/admin/v-tags/:id", requirePerm("vTags.manage"), async (c) => c.json(await updateVTag(c.req.param("id").slice(0, 40), await json(c, vTagBody))));
admin.delete("/admin/v-tags/:id", requirePerm("vTags.manage"), async (c) => c.json(await deleteVTag(c.req.param("id").slice(0, 40))));

// Staff only: a 3-4 digit official ID (100-9999) in place of the 9-digit one, or null for a regular 9-digit ID again.
// Special IDs people picked with a voucher: they wait here for approval.
// The panel's sidebar: how many things wait for this person's decision, only in the queues their role decides (0 otherwise).
admin.get("/admin/waiting", async (c) => {
  const mine = await permissionsOf(c.get("user"));
  const n = (perm: Permission, q: () => Promise<number>) => (mine.includes(perm) ? q() : 0);
  const [specialIds, sellers, payouts, team, songsWaiting] = await Promise.all([
    n("specialId.approve", specialIdWaitingCount),
    n("sellers.manage", () => db.$count(coinSellers, eq(coinSellers.status, "PENDING"))),
    n("withdrawals.decide", () => db.$count(withdrawals, eq(withdrawals.status, "PENDING"))),
    n("team.approve", () => db.$count(teamMembers, eq(teamMembers.status, "PENDING"))),
    n("songs.manage", () => db.$count(songs, eq(songs.pending, true))),
  ]);
  return c.json({ specialIds, sellers, withdrawals: payouts, team, songs: songsWaiting });
});

admin.get("/admin/special-id-requests", requirePerm("specialId.approve"), async (c) => c.json({ requests: await specialIdRequests() }));
admin.post("/admin/special-id-requests/:id/decision", requirePerm("specialId.approve"), async (c) => {
  const b = await json(c, z.object({ approve: z.boolean(), note: z.string().trim().max(200).nullable().optional() }));
  return c.json(await decideSpecialId(c.get("user"), schemas.uuid.parse(c.req.param("id")), b.approve, b.note || null));
});
admin.post("/admin/users/:userId/official-id", requirePerm("users.specialId"), async (c) => {
  const { officialId } = await json(c, z.object({ officialId: z.number().int().nullable() }));
  const u = await setOfficialId(schemas.uuid.parse(c.req.param("userId")), officialId);
  return c.json({ userId: u.id, publicId: u.publicId });
});

admin.get("/admin/coin-sellers", requirePerm("sellers.manage"), async (c) => {
  const status = z.enum(["PENDING", "APPROVED", "REJECTED"]).default("APPROVED").parse(c.req.query("status"));
  return c.json({ sellers: await listSellers(status) });
});

// Approve an application or appoint anyone directly (approve: true); revoke any seller (approve: false).
admin.post("/admin/coin-sellers/:userId/decision", requirePerm("sellers.manage"), async (c) => {
  const { approve } = await json(c, z.object({ approve: z.boolean() }));
  return c.json(await decideCoinSeller(schemas.uuid.parse(c.req.param("userId")), approve));
});

// ---------- agencies ----------

admin.get("/admin/agencies", requirePerm("agencies.manage"), async (c) => c.json({ agencies: await agencies.listAgencies() }));

// Create an agency for a user (profile ID, special ID or name); they become its owner. kind: its salary sheet.
admin.post("/admin/agencies", requirePerm("agencies.manage"), async (c) => {
  const b = await json(c, z.object({ owner: z.string().trim().min(1).max(40), name: z.string().trim().min(2).max(30), kind: z.enum(["AUDIO", "LIVE"], { message: "Choose the agency type: Audio or Live" }) }));
  const owner = await findUserByRef(b.owner);
  if (owner.id === c.get("user").id) return c.json(await agencies.createAgency(owner, b.name, b.kind), 201);
  await agencies.assertCanOwn(owner);
  return c.json(await offer(c.get("user"), owner, { kind: "AGENCY", agencyName: b.name, agencyKind: b.kind }), 201); // starts when they accept
});

admin.patch("/admin/agencies/:agencyId", requirePerm("agencies.manage"), async (c) => {
  const b = await json(c, z.object({ name: z.string().trim().min(2).max(30).optional(), status: z.enum(["ACTIVE", "SUSPENDED", "CLOSED"]).optional(), kind: z.enum(["AUDIO", "LIVE"]).optional() }));
  return c.json(await agencies.updateAgency(schemas.uuid.parse(c.req.param("agencyId")), b));
});

// Move an agency to a new owner (profile ID, special ID or name). Only staff can; owners can't hand agencies over.
admin.post("/admin/agencies/:agencyId/owner", requirePerm("agencies.manage"), async (c) => {
  const b = await json(c, z.object({ owner: z.string().trim().min(1).max(40) }));
  return c.json(await agencies.transferAgency(c.get("user"), schemas.uuid.parse(c.req.param("agencyId")), (await findUserByRef(b.owner)).id));
});

// Agency image: JPEG/PNG (multipart "file").
admin.post("/admin/agencies/:agencyId/image", requirePerm("agencies.manage"), async (c) => {
  const file = (await c.req.formData().catch(() => null))?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  return c.json(await agencies.setAgencyImage(schemas.uuid.parse(c.req.param("agencyId")), `/v1/uploads/${(await store(file, ["image"])).name}`));
});

// ---------- salaries and withdrawals ----------

const monthParam = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Month as YYYY-MM");
admin.get("/admin/salaries/:month", requirePerm("salaries.pay"), async (c) => c.json(await salaries.salarySheet(monthParam.parse(c.req.param("month")))));
admin.post("/admin/salaries/:month/pay", requirePerm("salaries.pay"), async (c) => c.json(await salaries.payMonth(c.get("user"), monthParam.parse(c.req.param("month")))));

// Coins bet and paid out in the games, and the app's profit, for a date range grouped by day/week/month/year.
admin.get("/admin/analytics", requirePerm("analytics.view"), async (c) => c.json(await analytics()));
admin.get("/admin/game-profit", requirePerm("games.profit"), async (c) => c.json(await gameProfit(profitQuery.parse(c.req.query()))));

// Feature switches: the coin games (all of them together) on or off for everyone.
// Referrals: the rewards for each side, totals, and the latest invites (with why one didn't count).
admin.get("/admin/referrals", requirePerm("events.manage"), async (c) => c.json(await referrals.adminList()));
// Audit log: staff and business-team changes. actor: profile or special ID; from/to: ISO dates; before: paging.
admin.get("/admin/audit", requirePerm("audit.view"), async (c) => {
  const q = c.req.query();
  const actor = q.actor?.trim() ? await findUserByRef(q.actor.trim()) : null;
  const day = (s?: string) => (s && !Number.isNaN(Date.parse(s)) ? new Date(s) : undefined);
  return c.json(await audit.list({ actorId: actor?.id, role: q.role || undefined, from: day(q.from), to: day(q.to), before: q.before ? Number(q.before) || undefined : undefined }));
});

// Flying messages: the price and the free ones a day by level and SVIP.
admin.get("/admin/flying-message", requirePerm("gifts.manage"), async (c) => c.json(await flying.getSettings()));
admin.put("/admin/flying-message", requirePerm("gifts.manage"), async (c) => c.json(await flying.saveSettings(c.get("user"), await json(c, flying.flyingSettings))));
admin.put("/admin/referrals/settings", requirePerm("events.manage"), async (c) => c.json(await referrals.saveSettings(c.get("user"), await json(c, referrals.referralSettings))));
// Countries: the app's list, each with its own rooms, pins and ID prefix. They're turned off, never deleted.
const countryCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "The code is two letters, like PK");
const countryName = z.string().trim().min(2).max(40);
admin.get("/admin/countries", async (c) => c.json({ countries: await allCountries() }));
admin.post("/admin/countries", requirePerm("features.manage"), async (c) =>
  c.json(await createCountry(await json(c, z.object({ code: countryCode, name: countryName, idPrefix: z.number().int().min(10).max(99) }))), 201),
);
admin.patch("/admin/countries/:code", requirePerm("features.manage"), async (c) =>
  c.json(await updateCountry(countryCode.parse(c.req.param("code")), await json(c, z.object({ name: countryName.optional(), enabled: z.boolean().optional() }).refine((b) => b.name !== undefined || b.enabled !== undefined)))),
);
// Fix someone's country (their rooms move too; their ID stays).
admin.post("/admin/users/:userId/country", requirePerm("features.manage"), async (c) => {
  const { country } = await json(c, z.object({ country: countryCode }));
  await db.transaction((tx) => setCountry(tx, schemas.uuid.parse(c.req.param("userId")), country));
  return c.json({ country });
});
admin.get("/admin/features", requirePerm("features.manage"), async (c) => c.json({ live: await liveOn(), games: await gamesOn(), gameLevelLock: await gameLevelLockOn(), freeSongUpload: await freeSongsOn(), songAutoApprove: await songsAutoApproveOn() }));
// Song approval: songs users add go into the app at once (on), or wait for staff approval in Karaoke songs (off).
admin.post("/admin/features/song-approval", requirePerm("features.manage"), async (c) => {
  const { enabled } = await json(c, z.object({ enabled: z.boolean() }));
  return c.json(await setSongsAutoApproveOn(enabled, c.get("user").id));
});
// Free song upload: everyone may add karaoke songs on the website, not only song uploaders.
admin.post("/admin/features/free-songs", requirePerm("features.manage"), async (c) => {
  const { enabled } = await json(c, z.object({ enabled: z.boolean() }));
  return c.json(await setFreeSongsOn(enabled, c.get("user").id));
});
// Live streams: off stops new ones and ends those running.
admin.post("/admin/features/live", requirePerm("features.manage"), async (c) => {
  const { enabled } = await json(c, z.object({ enabled: z.boolean() }));
  const r = await setLiveOn(enabled, c.get("user").id);
  await sweepLives();
  return c.json(r);
});
admin.post("/admin/features/games", requirePerm("features.manage"), async (c) => {
  const { enabled } = await json(c, z.object({ enabled: z.boolean() }));
  return c.json(await setGamesOn(enabled, c.get("user").id));
});
// Game level lock: coin games open only from Level 3 (on, the default), or to every level (off).
admin.post("/admin/features/game-level-lock", requirePerm("features.manage"), async (c) => {
  const { enabled } = await json(c, z.object({ enabled: z.boolean() }));
  return c.json(await setGameLevelLock(enabled, c.get("user").id));
});

// Every coin movement (user wallets or seller wallets), newest first, filtered; format=csv downloads the same rows.
admin.get("/admin/coin-ledger", requirePerm("coins.audit"), async (c) => {
  const q = ledgerQuery.parse(c.req.query());
  if (q.format === "json") return c.json(await coinLedger(q));
  const name = `coin-ledger-${q.book}-${q.from ?? "start"}-to-${q.to ?? "now"}.csv`;
  return c.body(await coinLedgerCsv(q), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` });
});

// Coin purchases (Google Play, test orders, coin sellers), newest first, filtered; format=csv downloads the same rows.
admin.get("/admin/purchases", requirePerm("purchases.view"), async (c) => {
  const q = purchasesQuery.parse(c.req.query());
  if (q.format === "json") return c.json(await purchases(q));
  const name = `purchases-${q.source}-${q.from ?? "start"}-to-${q.to ?? "now"}.csv`;
  return c.body(await purchasesCsv(q), 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` });
});

admin.get("/admin/withdrawals",requirePerm("withdrawals.decide"), async (c) => {
  const status = z.enum(["PENDING", "PAID", "REJECTED"]).default("PENDING").parse(c.req.query("status"));
  return c.json({ withdrawals: await cash.listWithdrawals(status) });
});
admin.post("/admin/withdrawals/:id/decision", requirePerm("withdrawals.decide"), async (c) => {
  const b = await json(c, z.object({ paid: z.boolean(), note: z.string().trim().max(200).nullable().default(null) }));
  return c.json(await cash.decideWithdrawal(c.get("user"), schemas.uuid.parse(c.req.param("id")), b.paid, b.note || null));
});

// Create coins in a seller wallet.
admin.post("/admin/coin-sellers/:userId/mint", requirePerm("coins.mint"), async (c) => {
  const b = await json(c, z.object({ amount: schemas.coins, idempotencyKey: schemas.idempotencyKey }));
  rateLimit(`mint:${c.get("user").id}`, 60, 60_000);
  return c.json(await mint(c.get("user"), schemas.uuid.parse(c.req.param("userId")), b.amount, b.idempotencyKey));
});

// ---------- gift catalog ----------
// Multipart forms: the fields below as text, plus optional files "icon" (PNG/WebP) and "effect" (SVGA 2.x).

const giftFields = z.object({
  name: z.string().trim().min(1).max(24).optional(),
  coinPrice: z.coerce.number().int().min(1).max(10_000_000).optional(),
  maxQuantity: z.coerce.number().int().min(1).max(999).optional(),
  sortOrder: z.coerce.number().int().min(0).max(100_000).optional(),
  enabled: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  lightup: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  muted: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  lucky: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  categoryId: z.coerce.number().int().positive().optional(),
  minLevel: z.coerce.number().int().min(0).max(200).optional(), // 0: everyone
});
async function giftForm(c: Context<Env>) {
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AppError("VALIDATION_ERROR", 400, "Send the gift as a form");
  const text = Object.fromEntries(["name", "coinPrice", "maxQuantity", "sortOrder", "enabled", "lightup", "muted", "lucky", "categoryId", "minLevel"].flatMap((k) => {
    const v = form.get(k);
    return typeof v === "string" && v.trim() !== "" ? [[k, v]] : [];
  }));
  const file = (k: string) => {
    const v = form.get(k);
    return v instanceof File && v.size ? v : undefined;
  };
  return { fields: giftFields.parse(text), files: { icon: file("icon"), effect: file("effect") } };
}

// Emotes: who may send each one (min user level and/or SVIP tier; 0 = no requirement).
admin.get("/admin/emotes", requirePerm("gifts.manage"), async (c) => {
  const rules = new Map((await chat.emoteRuleList()).map((r) => [r.emote, r]));
  return c.json({ emotes: chat.pickerEmotes().map((e) => ({ ...e, minLevel: rules.get(e.key)?.minLevel ?? 0, minSvip: rules.get(e.key)?.minSvip ?? 0 })) });
});
admin.put("/admin/emotes/:emote", requirePerm("gifts.manage"), async (c) => {
  const emote = z.enum(chat.EMOTES).parse(c.req.param("emote"));
  const b = await json(c, z.object({ minLevel: z.number().int().min(0).max(200), minSvip: z.number().int().min(0).max(20) }));
  return c.json(await chat.setEmoteRule(c.get("user"), emote, b.minLevel, b.minSvip));
});

// Banned words: the list, the latest messages it stopped, and which words stop the most.
admin.get("/admin/words", requirePerm("words.manage"), async (c) => c.json(await words.list()));
admin.post("/admin/words", requirePerm("words.manage"), async (c) => {
  const b = await json(c, z.object({ words: z.string().trim().min(1).max(2000), whole: z.boolean() }));
  // Several at once: one per line or separated by commas.
  const list = [...new Set(b.words.split(/[\n,]+/).map((w) => w.trim()).filter(Boolean))].slice(0, 200);
  for (const w of list) await words.add(w, b.whole);
  return c.json({ added: list.length });
});
admin.delete("/admin/words/:id", requirePerm("words.manage"), async (c) => (await words.remove(schemas.uuid.parse(c.req.param("id"))), c.json({ ok: true })));

admin.get("/admin/gifts", requirePerm("gifts.manage"), async (c) => c.json({ gifts: await giftAdmin.listAllGifts() }));

admin.post("/admin/gifts", requirePerm("gifts.manage"), async (c) => {
  const { fields, files } = await giftForm(c);
  const { name, coinPrice, maxQuantity = 99, sortOrder = 100, categoryId = 1, lightup = false, muted = false, lucky = false, minLevel = 0 } = fields;
  if (!name || !coinPrice) throw new AppError("VALIDATION_ERROR", 400, "A gift needs a name and a price");
  return c.json(await giftAdmin.createGift(c.get("user"), { name, coinPrice, maxQuantity, sortOrder, categoryId, lightup, muted, lucky, minLevel }, files), 201);
});

admin.patch("/admin/gifts/:giftId", requirePerm("gifts.manage"), async (c) => {
  const { fields, files } = await giftForm(c);
  return c.json(await giftAdmin.updateGift(c.get("user"), z.string().min(1).max(64).parse(c.req.param("giftId")), fields, files));
});

// Gift box tabs: add, rename, reorder, hide (JSON).
const categoryFields = z.object({
  name: z.string().trim().min(1).max(20).optional(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  enabled: z.boolean().optional(),
});

admin.get("/admin/gift-categories", requirePerm("gifts.manage"), async (c) => c.json({ categories: await giftAdmin.listAllCategories() }));

admin.post("/admin/gift-categories", requirePerm("gifts.manage"), async (c) => {
  const b = await json(c, categoryFields.required({ name: true }));
  return c.json(await giftAdmin.createCategory(b.name, b.sortOrder ?? 100), 201);
});

admin.patch("/admin/gift-categories/:id", requirePerm("gifts.manage"), async (c) => {
  const b = await json(c, categoryFields);
  return c.json(await giftAdmin.updateCategory(z.coerce.number().int().positive().parse(c.req.param("id")), b));
});

// Karaoke songs (multipart): title, artist, durationMs (optional), enabled, lyrics (LRC text) or lyricsFile; files
// track (backing track, needed to create), original (with vocals, optional), cover (image, needed to create).
const songFields = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  artist: z.string().trim().max(80).optional(),
  durationMs: z.coerce.number().int().min(10_000).max(1_800_000).optional(),
  enabled: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  lyrics: z.string().max(200_000).optional(),
  // Comma-separated genre names ("" clears them); voice "" clears it. Left out: unchanged.
  genres: z.string().transform((v) => [...new Set(v.split(",").map((g) => g.trim()).filter(Boolean))]).pipe(z.array(z.enum(songAdmin.GENRES)).max(5)).optional(),
  voice: z.union([z.enum(songAdmin.VOICES), z.literal("").transform(() => null)]).optional(),
});
async function songForm(c: Context<Env>) {
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AppError("VALIDATION_ERROR", 400, "Send the song as a form");
  const file = (k: string) => {
    const v = form.get(k);
    return v instanceof File && v.size ? v : undefined;
  };
  const text = Object.fromEntries(["title", "artist", "durationMs", "enabled", "lyrics", "genres", "voice"].flatMap((k) => {
    const v = form.get(k);
    return typeof v === "string" && (v.trim() !== "" || k === "genres" || k === "voice") ? [[k, v]] : [];
  }));
  const lyricsFile = file("lyricsFile");
  if (lyricsFile) {
    if (lyricsFile.size > 200_000) throw new AppError("VALIDATION_ERROR", 400, "The lyrics file is too large");
    text.lyrics = await lyricsFile.text();
  }
  return { fields: songFields.parse(text), files: { track: file("track"), original: file("original"), cover: file("cover") } };
}

admin.get("/admin/songs", requirePerm("songs.manage"), async (c) => c.json(await songAdmin.listAll()));
admin.get("/admin/songs/:songId", requirePerm("songs.manage"), async (c) => {
  if (!z.string().uuid().safeParse(c.req.param("songId")).success) throw new AppError("NOT_FOUND", 404, "That song is gone");
  const [song] = (await songAdmin.listAll(c.req.param("songId"))).songs;
  if (!song) throw new AppError("NOT_FOUND", 404, "That song is gone");
  return c.json(song);
});

// Make someone a song uploader (or not): they can then add songs on the website's Add songs page, with no staff role.
admin.post("/admin/users/:userId/song-uploader", requirePerm("songs.manage"), async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  const [u] = await db.update(users).set({ songUploader: on }).where(eq(users.id, schemas.uuid.parse(c.req.param("userId")))).returning({ userId: users.id, songUploader: users.songUploader });
  if (!u) throw new AppError("USER_NOT_FOUND", 404);
  return c.json(u);
});

// The website's Add songs page, for anyone signed in: may I add songs, the songs I added, add one. Not under /admin/*,
// so no staff role is needed; uploadAccess decides.
admin.get("/song-uploads/access", requireAuth, async (c) => c.json({ access: await songAdmin.uploadAccess(c.get("user")) }));
admin.get("/song-uploads", requireAuth, async (c) => c.json(await songAdmin.mySongs(c.get("user").id)));
admin.post("/song-uploads", requireAuth, async (c) => {
  const user = c.get("user");
  await songAdmin.assertCanUpload(user);
  rateLimit(`songs:upload:${user.id}`, 20, 3_600_000); // 20 songs an hour
  const { fields, files } = await songForm(c);
  if (!fields.title || !fields.lyrics) throw new AppError("VALIDATION_ERROR", 400, "A song needs a title and lyrics");
  // Staff songs go in at once; everyone else's wait for approval unless Song approval is set to automatic.
  const pending = (await songAdmin.uploadAccess(user)) !== "staff" && !(await songsAutoApproveOn());
  return c.json({ ...(await songAdmin.createSong(user, { ...fields, enabled: true, pending, title: fields.title, lyrics: fields.lyrics }, files)), pending }, 201);
});

admin.post("/admin/songs", requirePerm("songs.manage"), async (c) => {
  const { fields, files } = await songForm(c);
  if (!fields.title || !fields.lyrics) throw new AppError("VALIDATION_ERROR", 400, "A song needs a title and lyrics");
  return c.json(await songAdmin.createSong(c.get("user"), { ...fields, title: fields.title, lyrics: fields.lyrics }, files), 201);
});

admin.patch("/admin/songs/:songId", requirePerm("songs.manage"), async (c) => {
  const { fields, files } = await songForm(c);
  return c.json(await songAdmin.updateSong(c.get("user"), schemas.uuid.parse(c.req.param("songId")), fields, files));
});
