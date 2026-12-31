import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, isUniqueViolation, type Tx } from "../db";
import { blocks, giftBag, giftCatalog, giftCategories, giftLightups, giftTransactions, luckyGiftSends, roomParticipants, rooms, roomSeats, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { emitToRoom, io } from "../io";
import { AppError } from "../lib/errors";
import { levelOf } from "../lib/levels";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { refreshCharisma, refreshPk, systemMessage, userSummary } from "./rooms";
import { refreshLivePk } from "./live";
import { awardGift } from "./cp";
import { afterMemberGift } from "./familyLevels";
import { creditGifts } from "./diamonds";
import { assertCanPlay, gamesOn } from "./flags";
import { LUCKY_CONTRIBUTION, LUCKY_TOP, luckyReceipts, luckyReceiptsOf, luckyShare, rollLucky } from "../lib/luckyGift";
import { unionAll } from "drizzle-orm/pg-core";
import { giftCoins as karaokeCoins } from "./karaoke";
import { announceToAllRooms } from "./svip";

export type GiftInput = { recipientUserId: string; giftId: string; quantity: number; fromBag?: boolean }; // fromBag: free, out of the sender's Bag
type GiftTx = typeof giftTransactions.$inferSelect;

// A category tied to events shows only while one of them is live (event gifts).
const outsideEvents = sql`(not exists (select 1 from events e where e.gift_category_id = ${giftCategories.id})
  or exists (select 1 from events e where e.gift_category_id = ${giftCategories.id} and e.published and e.starts_at <= now() and now() < e.ends_at))`;

// The gift box: shown gifts in shown categories (each gift carries its categoryId; the tabs come from listCategories).
// Lucky gifts are a coin game: hidden while the games switch is off.
const luckyShown = async () => ((await gamesOn()) ? undefined : eq(giftCatalog.lucky, false));

export const listGifts = async () =>
  db
    .select({ gift: giftCatalog })
    .from(giftCatalog)
    .innerJoin(giftCategories, eq(giftCategories.id, giftCatalog.categoryId))
    .where(and(eq(giftCatalog.enabled, true), eq(giftCategories.enabled, true), outsideEvents, await luckyShown()))
    .orderBy(asc(giftCatalog.sortOrder))
    .then((rows) => rows.map((r) => r.gift));

// The gift box tabs, in order: shown categories that have at least one shown gift.
export const listCategories = async () =>
  db
    .selectDistinct({ id: giftCategories.id, name: giftCategories.name, sortOrder: giftCategories.sortOrder })
    .from(giftCategories)
    .innerJoin(giftCatalog, and(eq(giftCatalog.categoryId, giftCategories.id), eq(giftCatalog.enabled, true), await luckyShown()))
    .where(and(eq(giftCategories.enabled, true), outsideEvents))
    .orderBy(asc(giftCategories.sortOrder), asc(giftCategories.id));

// My Bag: gifts I was given (event prizes and tasks, staff grants), with how many of each. Listed with their details,
// as a gift's category may be hidden now (an event that ended).
export const listBag = (userId: string) =>
  db
    .select({ gift: giftCatalog, count: giftBag.count })
    .from(giftBag)
    .innerJoin(giftCatalog, eq(giftCatalog.id, giftBag.giftId))
    .where(and(eq(giftBag.userId, userId), sql`${giftBag.count} > 0`, eq(giftCatalog.enabled, true)))
    .orderBy(desc(giftBag.updatedAt))
    .then((rows) => rows.map((r) => ({ ...r.gift, count: r.count })));

// Pays for gifts inside the send transaction: `coins` out of the wallet, or `pieces` of the gift out of the sender's Bag
// (free: no coins move, no ledger row). Returns the coin balance afterwards.
async function payFor(tx: Tx, senderId: string, giftId: string, coins: number, pieces: number, fromBag: boolean | undefined) {
  if (fromBag) {
    const [b] = await tx
      .update(giftBag)
      .set({ count: sql`${giftBag.count} - ${pieces}`, updatedAt: new Date() })
      .where(and(eq(giftBag.userId, senderId), eq(giftBag.giftId, giftId), gte(giftBag.count, pieces)))
      .returning();
    if (!b) throw new AppError("BAG_EMPTY", 409, "You don't have that many of this gift in your Bag");
    return getBalanceTx(tx, senderId);
  }
  const [wallet] = await tx
    .update(walletAccounts)
    .set({ balance: sql`${walletAccounts.balance} - ${coins}`, version: sql`${walletAccounts.version} + 1` })
    .where(and(eq(walletAccounts.userId, senderId), gte(walletAccounts.balance, coins)))
    .returning();
  if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402);
  return wallet.balance;
}
const getBalanceTx = async (tx: Tx, userId: string) => (await tx.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)))[0]?.balance ?? 0;

export async function getBalance(userId: string) {
  const [w] = await db.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId));
  return w?.balance ?? 0;
}

export async function ledger(userId: string, cursor: number | undefined, limit: number) {
  const rows = await db
    .select()
    .from(walletLedger)
    .where(and(eq(walletLedger.userId, userId), cursor ? lt(walletLedger.id, cursor) : undefined))
    .orderBy(desc(walletLedger.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return { entries: page, nextCursor: rows.length > limit ? String(page.at(-1)!.id) : null };
}

const findPrior = async (senderId: string, key: string) =>
  (await db.select().from(giftTransactions).where(and(eq(giftTransactions.senderId, senderId), eq(giftTransactions.idempotencyKey, key))))[0];

async function replay(prior: GiftTx, roomId: string, input: GiftInput) {
  const same = prior.roomId === roomId && prior.recipientId === input.recipientUserId && prior.giftId === input.giftId && prior.quantity === input.quantity;
  if (!same) throw new AppError("IDEMPOTENCY_CONFLICT", 409, "Idempotency key reused with a different request");
  return { transaction: prior, balance: await getBalance(prior.senderId), replayed: true };
}

const active = (roomId: string, userId: string) =>
  and(eq(roomParticipants.roomId, roomId), eq(roomParticipants.userId, userId), isNull(roomParticipants.leftAt));

// recipientUserIds: only these people on stage (picked one by one in the gift sheet); left out = everyone seated.
export type GiftAllInput = { giftId: string; quantity: number; fromBag?: boolean; recipientUserIds?: string[] };

// Batch rows share the client key: "<key>#<recipientId>", so a retry finds the whole batch.
const findBatch = (senderId: string, key: string) =>
  db
    .select()
    .from(giftTransactions)
    .where(and(eq(giftTransactions.senderId, senderId), sql`starts_with(${giftTransactions.idempotencyKey}, ${key + "#"})`));

async function replayBatch(prior: GiftTx[], roomId: string, input: GiftAllInput) {
  const same = prior.every((t) => t.roomId === roomId && t.giftId === input.giftId && t.quantity === input.quantity);
  if (!same) throw new AppError("IDEMPOTENCY_CONFLICT", 409, "Idempotency key reused with a different request");
  return { transactions: prior, balance: await getBalance(prior[0]!.senderId), replayed: true };
}

// One gift to everyone seated right now (sender included if seated), charged as one atomic debit.
// Light-up (Gift Wall): the first sender lights the gift; someone else takes it over only once their total of this gift
// to this person, ever (all sends added up), is more than the holder's total. A tie keeps the holder. null when
// nothing changed; else who held it before (null = lit for the first time). Inside the gift's transaction, after
// this send's row is written, so the totals include it.
async function lightUp(tx: Tx, senderId: string, recipientId: string, giftId: string) {
  if (senderId === recipientId) return null; // a gift to yourself never lights your own wall
  const where = and(eq(giftLightups.recipientId, recipientId), eq(giftLightups.giftId, giftId));
  const [held] = await tx.select({ senderId: giftLightups.senderId }).from(giftLightups).where(where).for("update");
  if (held?.senderId === senderId) return null;
  if (held) {
    const totals = await tx
      .select({ senderId: giftTransactions.senderId, n: sql<number>`sum(${giftTransactions.quantity})::int` })
      .from(giftTransactions)
      .where(and(eq(giftTransactions.recipientId, recipientId), eq(giftTransactions.giftId, giftId), eq(giftTransactions.status, "SETTLED"), inArray(giftTransactions.senderId, [senderId, held.senderId])))
      .groupBy(giftTransactions.senderId);
    const n = (id: string) => totals.find((t) => t.senderId === id)?.n ?? 0;
    if (n(senderId) <= n(held.senderId)) return null;
  }
  await tx
    .insert(giftLightups)
    .values({ recipientId, giftId, senderId })
    .onConflictDoUpdate({ target: [giftLightups.recipientId, giftLightups.giftId], set: { senderId, litAt: sql`now()` } });
  return { recipientId, before: held?.senderId ?? null };
}

// Tells the room someone lit up a gift on a person's wall, or took it over from its last holder.
async function announceLightUps(roomId: string, sender: User, gift: { id: string; name: string }, lit: { recipientId: string; before: string | null }[]) {
  if (!lit.length) return;
  const ids = [...new Set(lit.flatMap((l) => (l.before ? [l.recipientId, l.before] : [l.recipientId])))];
  const names = new Map((await db.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, ids))).map((u) => [u.id, u.name]));
  for (const l of lit) {
    const to = names.get(l.recipientId) ?? "someone";
    const body = l.before ? `${sender.displayName} took over ${gift.name} on ${to}'s Gift Wall from ${names.get(l.before) ?? "someone"}` : `${sender.displayName} lit up ${gift.name} on ${to}'s Gift Wall`;
    await systemMessage(roomId, body, { kind: "LIGHTUP", userId: sender.id, recipientId: l.recipientId, giftId: gift.id });
  }
}

// Lucky gifts: charged like any gift, but recorded only in lucky_gift_sends, so no PK, CP, family points or light-ups.
// LUCKY_CONTRIBUTION (10%) of the cost counts as the sender's contribution and, split between the receivers, as their
// charisma and diamonds (into a host's salary pool like any gift). Each piece to each person rolls once and
// the sender wins back price × multiplier (lib/luckyGift.ts, 90% payback). Runs inside the send's transaction.
type Gift = typeof giftCatalog.$inferSelect;
type LuckyPlay = typeof luckyGiftSends.$inferSelect;
async function playLucky(tx: Tx, sender: User, roomId: string, gift: Gift, quantity: number, recipientIds: string[], key: string, fromBag?: boolean) {
  if (fromBag) throw new AppError("LUCKY_NOT_IN_BAG", 400, "Lucky gifts can't be sent from the Bag");
  await assertCanPlay(sender);
  const rolls = quantity * recipientIds.length;
  const cost = gift.coinPrice * rolls;
  // ×1000 on every roll must still fit the int wallet columns.
  if (cost > 1_000_000) throw new AppError("LUCKY_TOO_BIG", 400, "Send fewer lucky gifts at once");
  await payFor(tx, sender.id, gift.id, cost, rolls, false);
  const { sum, best } = rollLucky(rolls);
  const win = gift.coinPrice * sum;
  const [play] = await tx.insert(luckyGiftSends).values({ senderId: sender.id, roomId, giftId: gift.id, recipientIds, quantity, cost, win, best, idempotencyKey: key }).returning();
  await tx.insert(walletLedger).values({ userId: sender.id, entryType: "LUCKY_GIFT_BET", amount: -cost, referenceType: "LUCKY_GIFT", referenceId: play!.id });
  if (win) {
    await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} + ${win}`, version: sql`${walletAccounts.version} + 1` })
      .where(eq(walletAccounts.userId, sender.id));
    await tx.insert(walletLedger).values({ userId: sender.id, entryType: "LUCKY_GIFT_WIN", amount: win, referenceType: "LUCKY_GIFT", referenceId: play!.id });
  }
  const [room] = await tx.select({ kind: rooms.kind }).from(rooms).where(eq(rooms.id, roomId));
  const share = luckyShare(cost, recipientIds.length);
  await creditGifts(tx, recipientIds.map((recipientId) => ({ id: play!.id, recipientId, coinsDebited: share })), room!.kind);
  return { play: play!, balance: await getBalanceTx(tx, sender.id) };
}

const findLucky = async (senderId: string, key: string) =>
  (await db.select().from(luckyGiftSends).where(and(eq(luckyGiftSends.senderId, senderId), eq(luckyGiftSends.idempotencyKey, key))))[0];

async function replayLucky(prior: LuckyPlay, roomId: string, giftId: string, quantity: number) {
  if (prior.roomId !== roomId || prior.giftId !== giftId || prior.quantity !== quantity) throw new AppError("IDEMPOTENCY_CONFLICT", 409, "Idempotency key reused with a different request");
  return { lucky: { win: prior.win, best: prior.best }, balance: await getBalance(prior.senderId), replayed: true };
}

// The room still sees the gift fly; only ×1000 is announced to the whole app.
async function announceLucky(sender: User, roomId: string, gift: Gift, play: LuckyPlay, to: { name: string; userId: string | null; seatIndex: number | null; recipients?: { userId: string; seatIndex: number }[] }) {
  emitToRoom(roomId, "room:gift:received", {
    transactionId: play.id,
    roomId,
    sender: { userId: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl },
    recipient: { userId: to.userId, displayName: to.name },
    recipients: to.recipients,
    seatIndex: to.seatIndex,
    gift: { id: gift.id, name: gift.name, assetUrl: gift.assetUrl, svg: gift.svg, animation: gift.animation, effect: gift.effect, muted: gift.muted },
    quantity: play.quantity,
    at: play.createdAt,
  });
  await systemMessage(roomId, `${sender.displayName} sent ${play.quantity}x ${gift.name} to ${to.name}`, { kind: "LUCKY_GIFT", userId: sender.id });
  if (play.best === LUCKY_TOP)
    io.emit("game:bigwin", { userId: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl, game: "lucky", amount: play.win, at: new Date() });
}
const luckyResult = async (play: LuckyPlay, balance: number) => {
  await refreshCharisma(play.roomId).catch(() => {}); // receivers' share counts on their seats; never fails the gift
  return { lucky: { win: play.win, best: play.best }, balance, replayed: false };
};

// One send worth this many coins or more is announced at the top of every room; tapping it joins that room.
export const BIG_GIFT_COINS = 50_000;
async function announceBigGift(sender: User, roomId: string, gift: Gift, quantity: number, worth: number, to: { userId: string | null; displayName: string }) {
  if (worth < BIG_GIFT_COINS) return;
  const [room] = await db.select({ title: rooms.title }).from(rooms).where(eq(rooms.id, roomId));
  announceToAllRooms(sender, { kind: "BIG_GIFT", roomId, roomTitle: room?.title ?? "", gift: { id: gift.id, name: gift.name, svg: gift.svg, assetUrl: gift.assetUrl }, quantity, to });
}

export async function sendGiftToAllSeated(sender: User, roomId: string, input: GiftAllInput, idempotencyKey: string | undefined) {
  if (!idempotencyKey || idempotencyKey.length > 64) throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400);
  const prior = await findBatch(sender.id, idempotencyKey);
  if (prior.length) return replayBatch(prior, roomId, input);
  const luckyPrior = await findLucky(sender.id, idempotencyKey);
  if (luckyPrior) return replayLucky(luckyPrior, roomId, input.giftId, input.quantity);

  assertCanParticipate(sender);
  rateLimit(`gift:${sender.id}`, 20, 10_000);

  let result;
  try {
    result = await db.transaction(async (tx) => {
      // Same lock order as single gifts: the room share lock freezes the seat list until commit.
      const [room] = await tx.select().from(rooms).where(eq(rooms.id, roomId)).for("share");
      if (room?.status !== "LIVE") throw new AppError("ROOM_NOT_LIVE", 409);
      const [s] = await tx.select({ id: roomParticipants.id }).from(roomParticipants).where(active(roomId, sender.id));
      if (!s) throw new AppError("SENDER_NOT_IN_ROOM", 403);
      const onStage = await tx
        .select({ userId: roomSeats.occupantUserId, seatIndex: roomSeats.seatIndex })
        .from(roomSeats)
        .where(and(eq(roomSeats.roomId, roomId), isNotNull(roomSeats.occupantUserId)))
        .orderBy(asc(roomSeats.seatIndex));
      const picked = input.recipientUserIds && new Set(input.recipientUserIds);
      const seated = picked ? onStage.filter((r) => picked.has(r.userId!)) : onStage;
      if (picked && seated.length !== picked.size) throw new AppError("RECIPIENT_NOT_SEATED", 409, "Someone you picked left the stage");
      if (!seated.length) throw new AppError("NO_ONE_SEATED", 409, "Nobody is on stage");

      const [gift] = await tx.select().from(giftCatalog).where(eq(giftCatalog.id, input.giftId));
      if (!gift?.enabled) throw new AppError("GIFT_DISABLED", 400);
      // A Bag gift was won: no level needed to send it.
      if (!input.fromBag && gift.minLevel && levelOf(sender.xp) < gift.minLevel) throw new AppError("GIFT_LEVEL", 403, `Reach Level ${gift.minLevel} to send this gift`);
      if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > gift.maxQuantity) throw new AppError("INVALID_QUANTITY", 400);
      if (gift.lucky) {
        const l = await playLucky(tx, sender, roomId, gift, input.quantity, seated.map((r) => r.userId!), idempotencyKey, input.fromBag);
        return { ...l, gift, seated, everyone: seated.length === onStage.length };
      }
      const each = gift.coinPrice * input.quantity;
      const total = each * seated.length;
      const balance = await payFor(tx, sender.id, gift.id, total, input.quantity * seated.length, input.fromBag);

      const txs = await tx
        .insert(giftTransactions)
        .values(
          seated.map((r) => ({
            senderId: sender.id,
            recipientId: r.userId!,
            giftId: gift.id,
            roomId,
            recipientSeatIndex: r.seatIndex,
            quantity: input.quantity,
            coinsDebited: each,
            fromBag: !!input.fromBag,
            idempotencyKey: `${idempotencyKey}#${r.userId}`,
          })),
        )
        .returning();
      // One ledger row per transaction so the ledger still sums to the balance (Bag gifts move no coins).
      if (!input.fromBag)
        await tx
          .insert(walletLedger)
          .values(txs.map((t) => ({ userId: sender.id, entryType: "GIFT_DEBIT", amount: -each, referenceType: "GIFT", referenceId: t.id })));
      await creditGifts(tx, txs, room.kind);
      const lit = [];
      for (const t of gift.lightup ? txs : []) {
        const l = await lightUp(tx, sender.id, t.recipientId, gift.id);
        if (l) lit.push(l);
      }
      return { transactions: txs, balance, gift, lit, everyone: seated.length === onStage.length };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const winner = await findBatch(sender.id, idempotencyKey);
      if (winner.length) return replayBatch(winner, roomId, input);
      const lucky = await findLucky(sender.id, idempotencyKey);
      if (lucky) return replayLucky(lucky, roomId, input.giftId, input.quantity);
    }
    throw e;
  }
  if ("play" in result) {
    const n = result.seated.length;
    const name = result.everyone ? `everyone on stage (${n})` : `${n} people on stage`;
    await announceLucky(sender, roomId, result.gift, result.play, { name, userId: null, seatIndex: null, recipients: result.seated.map((r) => ({ userId: r.userId!, seatIndex: r.seatIndex })) });
    await announceBigGift(sender, roomId, result.gift, result.play.quantity, result.play.cost, { userId: null, displayName: name });
    return luckyResult(result.play, result.balance);
  }

  const n = result.transactions.length;
  const whom = result.everyone ? `everyone on stage (${n})` : `${n} people on stage`;
  emitToRoom(roomId, "room:gift:received", {
    transactionId: result.transactions[0]!.id,
    roomId,
    sender: { userId: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl },
    recipient: { userId: null, displayName: whom },
    recipients: result.transactions.map((t) => ({ userId: t.recipientId, seatIndex: t.recipientSeatIndex })),
    seatIndex: null,
    gift: { id: result.gift.id, name: result.gift.name, assetUrl: result.gift.assetUrl, svg: result.gift.svg, animation: result.gift.animation, effect: result.gift.effect, muted: result.gift.muted },
    quantity: input.quantity,
    at: result.transactions[0]!.createdAt,
  });
  await systemMessage(roomId, `${sender.displayName} sent ${input.quantity}x ${result.gift.name} to ${whom}`, {
    kind: "GIFT_ALL",
    userId: sender.id,
  });
  await announceBigGift(sender, roomId, result.gift, input.quantity, result.gift.coinPrice * input.quantity * n, { userId: null, displayName: whom });
  await announceLightUps(roomId, sender, result.gift, result.lit);
  await refreshCharisma(roomId).catch(() => {}); // a stale counter must never fail the gift
  await refreshPk(roomId).catch(() => {});
  await refreshLivePk(roomId).catch(() => {});
  for (const t of result.transactions) await awardGift(sender.id, t.recipientId, t.coinsDebited).catch(() => {});
  for (const t of result.transactions) await karaokeCoins(roomId, t.recipientId, t.coinsDebited);
  await afterMemberGift(sender.id); // family level rewards; never throws
  return { transactions: result.transactions, balance: result.balance, replayed: false };
}

export async function sendGift(sender: User, roomId: string, input: GiftInput, idempotencyKey: string | undefined) {
  if (!idempotencyKey || idempotencyKey.length > 128) throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400);
  const prior = await findPrior(sender.id, idempotencyKey);
  if (prior) return replay(prior, roomId, input);
  const luckyPrior = await findLucky(sender.id, idempotencyKey);
  if (luckyPrior) return replayLucky(luckyPrior, roomId, input.giftId, input.quantity);

  assertCanParticipate(sender);
  rateLimit(`gift:${sender.id}`, 20, 10_000);
  // Self-gifting is allowed (product decision): you can gift yourself while seated.

  let result;
  try {
    result = await db.transaction(async (tx) => {
      // Lock order everywhere: room -> seat -> wallet. FOR SHARE blocks seat changes until we commit,
      // so the recipient cannot leave their seat between the check and the debit.
      const [room] = await tx.select().from(rooms).where(eq(rooms.id, roomId)).for("share");
      if (room?.status !== "LIVE") throw new AppError("ROOM_NOT_LIVE", 409);
      const [s] = await tx.select({ id: roomParticipants.id }).from(roomParticipants).where(active(roomId, sender.id));
      if (!s) throw new AppError("SENDER_NOT_IN_ROOM", 403);
      // Anyone can be gifted from the room, even offline or elsewhere (tagged in chat, or from the invite list).
      // Seated: the gift counts for their seat (charisma, PK); otherwise recipientSeatIndex is -1.
      const [seat] = await tx
        .select({ seatIndex: roomSeats.seatIndex })
        .from(roomSeats)
        .where(and(eq(roomSeats.roomId, roomId), eq(roomSeats.occupantUserId, input.recipientUserId)));
      if (!seat && input.recipientUserId === sender.id) throw new AppError("RECIPIENT_NOT_SEATED", 409, "Take a seat to gift yourself");
      if (!seat) {
        const [to] = await tx.select({ status: users.status }).from(users).where(eq(users.id, input.recipientUserId));
        if (to?.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404, "You can't send gifts to this person");
        const [blocked] = await tx
          .select({ a: blocks.blockerId })
          .from(blocks)
          .where(or(and(eq(blocks.blockerId, sender.id), eq(blocks.blockedId, input.recipientUserId)), and(eq(blocks.blockerId, input.recipientUserId), eq(blocks.blockedId, sender.id))));
        if (blocked) throw new AppError("BLOCKED", 403, "You can't send gifts to this person");
      }

      const [gift] = await tx.select().from(giftCatalog).where(eq(giftCatalog.id, input.giftId));
      if (!gift?.enabled) throw new AppError("GIFT_DISABLED", 400);
      if (!input.fromBag && gift.minLevel && levelOf(sender.xp) < gift.minLevel) throw new AppError("GIFT_LEVEL", 403, `Reach Level ${gift.minLevel} to send this gift`);
      if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > gift.maxQuantity) throw new AppError("INVALID_QUANTITY", 400);
      if (gift.lucky) return { ...(await playLucky(tx, sender, roomId, gift, input.quantity, [input.recipientUserId], idempotencyKey, input.fromBag)), gift, seat };
      const cost = gift.coinPrice * input.quantity;
      const balance = await payFor(tx, sender.id, gift.id, cost, input.quantity, input.fromBag);

      const [g] = await tx
        .insert(giftTransactions)
        .values({
          senderId: sender.id,
          recipientId: input.recipientUserId,
          giftId: gift.id,
          roomId,
          recipientSeatIndex: seat?.seatIndex ?? -1,
          quantity: input.quantity,
          coinsDebited: cost,
          fromBag: !!input.fromBag,
          idempotencyKey,
        })
        .returning();
      if (!input.fromBag) await tx.insert(walletLedger).values({ userId: sender.id, entryType: "GIFT_DEBIT", amount: -cost, referenceType: "GIFT", referenceId: g!.id });
      await creditGifts(tx, [g!], room.kind); // the recipient's diamonds
      const lit = gift.lightup ? await lightUp(tx, sender.id, input.recipientUserId, gift.id) : null; // only light-up gifts
      return { transaction: g!, balance, gift, lit };
    });
  } catch (e) {
    // Two concurrent requests with one key: the loser rolls back and returns the winner's result.
    if (isUniqueViolation(e)) {
      const winner = await findPrior(sender.id, idempotencyKey);
      if (winner) return replay(winner, roomId, input);
      const lucky = await findLucky(sender.id, idempotencyKey);
      if (lucky) return replayLucky(lucky, roomId, input.giftId, input.quantity);
    }
    throw e;
  }

  const [recipient] = await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, input.recipientUserId));
  if ("play" in result) {
    await announceLucky(sender, roomId, result.gift, result.play, { name: recipient?.displayName ?? "", userId: input.recipientUserId, seatIndex: result.seat?.seatIndex ?? null });
    await announceBigGift(sender, roomId, result.gift, result.play.quantity, result.play.cost, { userId: input.recipientUserId, displayName: recipient?.displayName ?? "" });
    return luckyResult(result.play, result.balance);
  }
  const t = result.transaction;
  emitToRoom(roomId, "room:gift:received", {
    transactionId: t.id,
    roomId,
    sender: { userId: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl },
    recipient: { userId: t.recipientId, displayName: recipient?.displayName },
    seatIndex: t.recipientSeatIndex < 0 ? null : t.recipientSeatIndex, // null: not on a seat
    gift: { id: result.gift.id, name: result.gift.name, assetUrl: result.gift.assetUrl, svg: result.gift.svg, animation: result.gift.animation, effect: result.gift.effect, muted: result.gift.muted },
    quantity: t.quantity,
    at: t.createdAt,
  });
  await systemMessage(roomId, `${sender.displayName} sent ${t.quantity}x ${result.gift.name} to ${recipient?.displayName}`, {
    kind: "GIFT",
    transactionId: t.id,
  });
  await announceBigGift(sender, roomId, result.gift, t.quantity, result.gift.coinPrice * t.quantity, { userId: t.recipientId, displayName: recipient?.displayName ?? "" });
  await announceLightUps(roomId, sender, result.gift, result.lit ? [result.lit] : []);
  await refreshCharisma(roomId).catch(() => {}); // a stale counter must never fail the gift
  await refreshPk(roomId).catch(() => {});
  await refreshLivePk(roomId).catch(() => {});
  await awardGift(sender.id, t.recipientId, t.coinsDebited).catch(() => {}); // CP level points; never fails the gift
  await karaokeCoins(roomId, t.recipientId, t.coinsDebited); // Solo: counts for the singer's song
  await afterMemberGift(sender.id); // family level rewards; never throws
  return { transaction: t, balance: result.balance, replayed: false };
}

// This week's gift totals for a profile card (Monday 00:00 to Sunday 23:59, India time; resets every Monday).
// contribution = coins spent on gifts sent (plus 10% of lucky gifts); charisma = coins' worth of gifts received (plus
// each receiver's share of 10% of lucky gifts).
const IST = sql.raw(`'Asia/Kolkata'`);
const weekStart = sql`(date_trunc('week', now() at time zone ${IST}) at time zone ${IST})`;
export async function weeklyGiftStats(userId: string) {
  const sum = (col: typeof giftTransactions.senderId | typeof giftTransactions.recipientId) =>
    sql<number>`(select coalesce(sum(${giftTransactions.coinsDebited}), 0) from ${giftTransactions}
      where ${col} = ${userId} and ${giftTransactions.status} = 'SETTLED' and ${giftTransactions.createdAt} >= ${weekStart})`.mapWith(Number);
  const { rows } = await db.execute<{ contribution: string; charisma: string; ends_at: Date }>(sql`select
    ${sum(giftTransactions.senderId)} + (select floor(coalesce(sum(${luckyGiftSends.cost}), 0) * ${LUCKY_CONTRIBUTION}::numeric) from ${luckyGiftSends}
      where ${luckyGiftSends.senderId} = ${userId} and ${luckyGiftSends.createdAt} >= ${weekStart}) as contribution,
    ${sum(giftTransactions.recipientId)} + (select coalesce(sum(l.coins), 0) from ${luckyReceiptsOf(userId)} l
      where l.recipient_id = ${userId} and l.created_at >= ${weekStart}) as charisma,
    ((date_trunc('week', now() at time zone ${IST}) + interval '1 week') at time zone ${IST}) as ends_at`);
  const r = rows[0]!;
  return { contribution: Number(r.contribution), charisma: Number(r.charisma), endsAt: new Date(r.ends_at) };
}

// The people behind a profile's weekly numbers, most coins first (up to 50): "received" = who sent them gifts this
// week (their charisma), "sent" = who they sent gifts to (their contribution). Same week and gifts as weeklyGiftStats.
export async function weeklyGiftPeople(userId: string, side: "received" | "sent", limit = 50) {
  const [me, them] = side === "received" ? [giftTransactions.recipientId, giftTransactions.senderId] : [giftTransactions.senderId, giftTransactions.recipientId];
  const coins = sql<number>`sum(${giftTransactions.coinsDebited})`.mapWith(Number);
  return db
    .select({ ...userSummary, coins })
    .from(giftTransactions)
    .innerJoin(users, eq(users.id, them))
    .where(and(eq(me, userId), eq(giftTransactions.status, "SETTLED"), gte(giftTransactions.createdAt, weekStart)))
    .groupBy(users.id)
    .orderBy(desc(coins), desc(sql`max(${giftTransactions.createdAt})`))
    .limit(limit);
}

// A person's light-up wall: each gift they've received and who holds it (the last to send it), newest first.
export async function lightupsOf(userId: string) {
  return db
    .select({ ...userSummary, giftId: giftLightups.giftId, litAt: giftLightups.litAt })
    .from(giftLightups)
    .innerJoin(users, eq(users.id, giftLightups.senderId))
    .where(eq(giftLightups.recipientId, userId))
    .orderBy(desc(giftLightups.litAt));
}

// Gift Wall details: everyone who has sent this gift to the person, most sent first (ties: whoever got there first, as on the wall). Self-gifts don't count.
export async function giftSenders(recipientId: string, giftId: string, limit = 100) {
  const count = sql<number>`sum(${giftTransactions.quantity})`.mapWith(Number);
  const lastAt = sql<Date>`max(${giftTransactions.createdAt})`;
  return db
    .select({ ...userSummary, count, lastAt })
    .from(giftTransactions)
    .innerJoin(users, eq(users.id, giftTransactions.senderId))
    .where(and(eq(giftTransactions.recipientId, recipientId), eq(giftTransactions.giftId, giftId), eq(giftTransactions.status, "SETTLED"), ne(giftTransactions.senderId, recipientId)))
    .groupBy(users.id)
    .orderBy(desc(count), lastAt)
    .limit(limit);
}

// Rankings: who sent (or received) the most gift coins today, this week (from Monday) or this month (from the 1st),
// India time; everywhere, or in one room. `me`: the viewer's own place and coins (null with no gifts in the period).
// shortcut: global lists sum the period's gifts on every request; cache them for a minute if gift volume gets large.
export type RankPeriod = "day" | "week" | "month";
export async function rankings(o: { by: "senders" | "receivers"; period: RankPeriod; roomId?: string; meId?: string; limit?: number }) {
  const since = sql`(date_trunc(${o.period}, now() at time zone ${IST}) at time zone ${IST})`;
  const gifts = db
    .select({ id: sql<string>`${o.by === "senders" ? giftTransactions.senderId : giftTransactions.recipientId}`.as("g_id"), coins: sql<number>`${giftTransactions.coinsDebited}::numeric`.as("g_coins"), roomId: sql<string>`${giftTransactions.roomId}`.as("g_room"), at: sql<Date>`${giftTransactions.createdAt}`.as("g_at") })
    .from(giftTransactions)
    .where(and(eq(giftTransactions.status, "SETTLED"), gte(giftTransactions.createdAt, since)));
  // Lucky gifts count LUCKY_CONTRIBUTION of their cost: all of it for the sender, split evenly between the receivers.
  const lucky =
    o.by === "senders"
      ? db
          .select({ id: sql<string>`${luckyGiftSends.senderId}`.as("g_id"), coins: sql<number>`${luckyGiftSends.cost} * ${LUCKY_CONTRIBUTION}::numeric`.as("g_coins"), roomId: sql<string>`${luckyGiftSends.roomId}`.as("g_room"), at: sql<Date>`${luckyGiftSends.createdAt}`.as("g_at") })
          .from(luckyGiftSends)
          .where(gte(luckyGiftSends.createdAt, since))
      : db
          .select({ id: sql<string>`l.recipient_id`.as("g_id"), coins: sql<number>`l.coins::numeric`.as("g_coins"), roomId: sql<string>`l.room_id`.as("g_room"), at: sql<Date>`l.created_at`.as("g_at") })
          .from(sql`${luckyReceipts} l`)
          .where(sql`l.created_at >= ${since}`);
  const g = unionAll(gifts, lucky).as("gs");
  const coins = sql<number>`floor(sum(${g.coins}))::float8`.mapWith(Number);
  const inRoom = o.roomId ? eq(g.roomId, o.roomId) : undefined;
  const rows = await db
    .select({ ...userSummary, coins })
    .from(g)
    .innerJoin(users, eq(users.id, g.id))
    .where(inRoom)
    .groupBy(users.id)
    .having(sql`floor(sum(${g.coins})) > 0`)
    .orderBy(desc(coins))
    .limit(o.limit ?? 50);
  if (!o.meId) return { rows, me: null };
  const t = db.$with("t").as(db.select({ id: g.id, coins: sql<number>`floor(sum(${g.coins}))`.as("total") }).from(g).where(inRoom).groupBy(g.id));
  const [mine] = await db
    .with(t)
    .select({ coins: sql<number>`${t.coins}::float8`.mapWith(Number), rank: sql<number>`(select count(*) + 1 from ${t} t2 where t2.total > ${t.coins})::int`.mapWith(Number) })
    .from(t)
    .where(and(eq(t.id, o.meId), sql`${t.coins} > 0`));
  return { rows, me: mine ?? null };
}

// A room's top gifters this week or this month (the room's crown chip).
export const topGifters = async (roomId: string, period: "week" | "month", limit = 20) => (await rankings({ by: "senders", period, roomId, limit })).rows;
