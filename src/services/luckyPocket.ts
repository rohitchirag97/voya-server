import { randomInt } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, isUniqueViolation } from "../db";
import { luckyPocketGrabs, luckyPockets, roomParticipants, rooms, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { emitToRoom } from "../io";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { announceToAllRooms } from "./svip";
import { systemMessage } from "./rooms";

// Lucky pocket: anyone in a room drops 1k–1M coins split into 5–100 random shares. It opens at once; anyone in the
// room grabs one share each; whatever is left after 5 minutes goes back to the sender. No platform cut.
export const POCKET = { minCoins: 1_000, maxCoins: 1_000_000, minShares: 5, maxShares: 100, openAfterMs: 0, lastsMs: 5 * 60_000 };

type Pocket = typeof luckyPockets.$inferSelect;

// Random shares that add up to exactly `coins`, each at least 1: every share is up to twice the fair share of what's
// left, so no one share can take almost everything; shuffled so the order of grabs doesn't matter.
export function splitShares(coins: number, shares: number) {
  const out: number[] = [];
  let left = coins;
  for (let n = shares; n > 1; n--) {
    const max = Math.min(Math.floor((left / n) * 2), left - (n - 1));
    const a = randomInt(1, Math.max(1, max) + 1);
    out.push(a);
    left -= a;
  }
  out.push(left);
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const sender = { userId: users.id, displayName: users.displayName, avatarUrl: users.avatarUrl };
// What the room sees: never the amounts still inside.
const view = (p: Pocket, from: { userId: string; displayName: string | null; avatarUrl: string | null }) => ({
  id: p.id,
  roomId: p.roomId,
  sender: from,
  coins: p.coins,
  shares: p.shares,
  left: p.left.length,
  status: p.status,
  opensAt: p.opensAt,
  expiresAt: p.expiresAt,
});
export type PocketView = ReturnType<typeof view>;

async function senderOf(id: string) {
  const [u] = await db.select(sender).from(users).where(eq(users.id, id));
  return u ?? { userId: id, displayName: null, avatarUrl: null };
}
const inRoom = (roomId: string, userId: string) =>
  db
    .select({ id: roomParticipants.id })
    .from(roomParticipants)
    .where(and(eq(roomParticipants.roomId, roomId), eq(roomParticipants.userId, userId), isNull(roomParticipants.leftAt)))
    .then((r) => r.length > 0);

export async function dropPocket(user: User, roomId: string, input: { coins: number; shares: number }, key: string | undefined) {
  if (!key || key.length > 64) throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400);
  const { coins, shares } = input;
  if (!Number.isInteger(coins) || coins < POCKET.minCoins || coins > POCKET.maxCoins) throw new AppError("INVALID_AMOUNT", 400, `Put in ${POCKET.minCoins.toLocaleString("en-IN")} to ${POCKET.maxCoins.toLocaleString("en-IN")} coins`);
  if (!Number.isInteger(shares) || shares < POCKET.minShares || shares > POCKET.maxShares) throw new AppError("INVALID_SHARES", 400, `Split it into ${POCKET.minShares} to ${POCKET.maxShares} shares`);
  const [prior] = await db.select().from(luckyPockets).where(and(eq(luckyPockets.senderId, user.id), eq(luckyPockets.idempotencyKey, key)));
  if (prior) return { pocket: view(prior, await senderOf(user.id)), balance: await balanceOf(user.id), replayed: true };

  assertCanParticipate(user);
  rateLimit(`pocket:${user.id}`, 5, 60_000);
  const [room] = await db.select({ status: rooms.status, title: rooms.title }).from(rooms).where(eq(rooms.id, roomId));
  if (room?.status !== "LIVE") throw new AppError("ROOM_NOT_LIVE", 409);
  if (!(await inRoom(roomId, user.id))) throw new AppError("SENDER_NOT_IN_ROOM", 403);

  let made;
  try {
    made = await db.transaction(async (tx) => {
      const [w] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} - ${coins}`, version: sql`${walletAccounts.version} + 1` })
        .where(and(eq(walletAccounts.userId, user.id), sql`${walletAccounts.balance} >= ${coins}`))
        .returning();
      if (!w) throw new AppError("INSUFFICIENT_COINS", 402);
      const now = Date.now();
      const [p] = await tx
        .insert(luckyPockets)
        .values({ roomId, senderId: user.id, coins, shares, left: splitShares(coins, shares), idempotencyKey: key, opensAt: new Date(now + POCKET.openAfterMs), expiresAt: new Date(now + POCKET.lastsMs) })
        .returning();
      await tx.insert(walletLedger).values({ userId: user.id, entryType: "LUCKY_POCKET_DROP", amount: -coins, referenceType: "LUCKY_POCKET", referenceId: p!.id });
      return { pocket: p!, balance: w.balance };
    });
  } catch (e) {
    if (isUniqueViolation(e)) return dropPocket(user, roomId, input, key); // a retry raced us: answer with its pocket
    throw e;
  }

  const v = view(made.pocket, { userId: user.id, displayName: user.displayName, avatarUrl: user.avatarUrl });
  emitToRoom(roomId, "room:pocket", v);
  await systemMessage(roomId, `🧧 ${user.displayName ?? "Someone"} dropped a lucky pocket of ${coins.toLocaleString("en-IN")} coins (${shares} shares). Tap to grab!`, { kind: "LUCKY_POCKET", userId: user.id, pocketId: v.id });
  announceToAllRooms(user, { kind: "LUCKY_POCKET", roomId, roomTitle: room.title, coins });
  return { pocket: v, balance: made.balance, replayed: false };
}

const balanceOf = async (userId: string) => (await db.select({ b: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)))[0]?.b ?? 0;

export async function grabPocket(user: User, pocketId: string) {
  assertCanParticipate(user);
  const [peek] = await db.select({ roomId: luckyPockets.roomId }).from(luckyPockets).where(eq(luckyPockets.id, pocketId));
  if (!peek) throw new AppError("NOT_FOUND", 404, "That lucky pocket is gone");
  if (!(await inRoom(peek.roomId, user.id))) throw new AppError("NOT_IN_ROOM", 403, "Join the room to grab");

  const r = await db.transaction(async (tx) => {
    const [p] = await tx.select().from(luckyPockets).where(eq(luckyPockets.id, pocketId)).for("update");
    if (!p) throw new AppError("NOT_FOUND", 404, "That lucky pocket is gone");
    const [mine] = await tx.select({ amount: luckyPocketGrabs.amount }).from(luckyPocketGrabs).where(and(eq(luckyPocketGrabs.pocketId, p.id), eq(luckyPocketGrabs.userId, user.id)));
    if (mine) throw new AppError("ALREADY_GRABBED", 409, `You already got ${mine.amount.toLocaleString("en-IN")} coins from this pocket`);
    if (p.status !== "OPEN" || !p.left.length) throw new AppError("POCKET_EMPTY", 409, "Too late, this pocket is empty");
    if (Date.now() < p.opensAt.getTime()) throw new AppError("POCKET_NOT_OPEN", 409, "Not open yet");
    if (Date.now() >= p.expiresAt.getTime()) throw new AppError("POCKET_EMPTY", 409, "Too late, this pocket has closed");

    const [amount, ...rest] = p.left;
    const [next] = await tx
      .update(luckyPockets)
      .set({ left: rest, status: rest.length ? "OPEN" : "EMPTY" })
      .where(eq(luckyPockets.id, p.id))
      .returning();
    await tx.insert(luckyPocketGrabs).values({ pocketId: p.id, userId: user.id, amount: amount! });
    const [w] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} + ${amount!}`, version: sql`${walletAccounts.version} + 1` })
      .where(eq(walletAccounts.userId, user.id))
      .returning();
    if (!w) throw new AppError("NO_WALLET", 409);
    await tx.insert(walletLedger).values({ userId: user.id, entryType: "LUCKY_POCKET_GRAB", amount: amount!, referenceType: "LUCKY_POCKET", referenceId: p.id });
    return { pocket: next!, amount: amount!, balance: w.balance };
  });

  emitToRoom(r.pocket.roomId, "room:pocket", view(r.pocket, await senderOf(r.pocket.senderId)));
  if (r.pocket.status === "EMPTY") await finished(r.pocket);
  return { amount: r.amount, balance: r.balance };
}

// Who got what, biggest first (the first row is Best Luck).
export async function pocketResult(pocketId: string) {
  const [p] = await db.select().from(luckyPockets).where(eq(luckyPockets.id, pocketId));
  if (!p) throw new AppError("NOT_FOUND", 404);
  const grabs = await db
    .select({ userId: users.id, displayName: users.displayName, avatarUrl: users.avatarUrl, amount: luckyPocketGrabs.amount, at: luckyPocketGrabs.createdAt })
    .from(luckyPocketGrabs)
    .innerJoin(users, eq(users.id, luckyPocketGrabs.userId))
    .where(eq(luckyPocketGrabs.pocketId, pocketId))
    .orderBy(desc(luckyPocketGrabs.amount), asc(luckyPocketGrabs.createdAt));
  return { pocket: view(p, await senderOf(p.senderId)), grabs };
}

// The pockets still open in a room, for someone who just came in, and which of them they already grabbed (the app
// stops floating those, so the next one can be reached).
export async function openPockets(roomId: string, userId: string) {
  const rows = await db.select({ p: luckyPockets, s: sender }).from(luckyPockets).innerJoin(users, eq(users.id, luckyPockets.senderId)).where(and(eq(luckyPockets.roomId, roomId), eq(luckyPockets.status, "OPEN"))).orderBy(asc(luckyPockets.createdAt));
  const ids = rows.map((r) => r.p.id);
  const grabbed = ids.length
    ? (await db.select({ id: luckyPocketGrabs.pocketId }).from(luckyPocketGrabs).where(and(eq(luckyPocketGrabs.userId, userId), inArray(luckyPocketGrabs.pocketId, ids)))).map((g) => g.id)
    : [];
  return { pockets: rows.map((r) => view(r.p, r.s)), grabbed };
}

async function finished(p: Pocket) {
  const { grabs } = await pocketResult(p.id);
  const from = (await senderOf(p.senderId)).displayName ?? "Someone";
  const best = grabs[0];
  const back = p.left.reduce((s, a) => s + a, 0);
  const body =
    p.status === "EMPTY"
      ? `🧧 ${from}'s lucky pocket is empty! Best luck: ${best?.displayName ?? "someone"} with ${best?.amount.toLocaleString("en-IN")} coins`
      : `🧧 ${from}'s lucky pocket closed. ${grabs.length} grabbed it${best ? `, best luck ${best.displayName} with ${best.amount.toLocaleString("en-IN")} coins` : ""}; ${back.toLocaleString("en-IN")} coins went back to ${from}`;
  await systemMessage(p.roomId, body, { kind: "LUCKY_POCKET_DONE", pocketId: p.id, bestUserId: best?.userId ?? null });
}

// Every minute: pockets past their 5 minutes give what's left back to the sender. Also after a restart.
export async function sweepPockets() {
  const due = await db.select({ id: luckyPockets.id }).from(luckyPockets).where(and(eq(luckyPockets.status, "OPEN"), lte(luckyPockets.expiresAt, new Date())));
  for (const { id } of due) {
    try {
      const done = await db.transaction(async (tx) => {
        const [p] = await tx.select().from(luckyPockets).where(eq(luckyPockets.id, id)).for("update");
        if (p?.status !== "OPEN") return null;
        const back = p.left.reduce((s, a) => s + a, 0);
        const [next] = await tx.update(luckyPockets).set({ status: "REFUNDED" }).where(eq(luckyPockets.id, id)).returning();
        if (back) {
          await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${back}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, p.senderId));
          await tx.insert(walletLedger).values({ userId: p.senderId, entryType: "LUCKY_POCKET_REFUND", amount: back, referenceType: "LUCKY_POCKET", referenceId: id });
        }
        return next!;
      });
      if (!done) continue;
      emitToRoom(done.roomId, "room:pocket", view(done, await senderOf(done.senderId)));
      await finished(done);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", msg: "pocket-sweep-failed", pocketId: id, err: String(e) }));
    }
  }
}
