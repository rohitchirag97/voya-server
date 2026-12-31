import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../db";
import { directMessages, dmReads, dmUnsends, SYSTEM_PHONE, users, type CoinNotice } from "../db/schema";
import { sql } from "drizzle-orm";
import { io, userChannel } from "../io";
import { sendPush } from "./push";

// Inbox messages live on phones, not here: the server only holds each one until the recipient's phone has it
// (it acks, and the row is deleted). These are the only places that hand a message to the phones.

type Msg = typeof directMessages.$inferSelect;
type Sender = { id: string; displayName: string | null; avatarUrl: string | null };

// Live delivery to both sides (the sender's phone keeps its own copy too), with who sent it so the recipient's inbox can
// show them without asking the server.
export function pushDm(msg: Msg, sender: Sender, extra: Record<string, unknown> = {}) {
  io.to(userChannel(msg.recipientId))
    .to(userChannel(msg.senderId))
    .emit("dm:new", { ...msg, ...extra, senderName: sender.displayName, sender: { userId: sender.id, displayName: sender.displayName, avatarUrl: sender.avatarUrl } });
  // And a phone notification, for when the app is closed (same tag as the app's own: they replace each other).
  sendPush([msg.recipientId], {
    kind: "dm",
    tag: `dm:${msg.senderId}`,
    title: sender.displayName ?? "New message",
    body: msg.imageUrl ? "📷 Photo" : msg.audioUrl ? "🎤 Voice message" : msg.body,
  });
}

// The recipient's phone saved these: forget them (only ones addressed to that user), and tell each sender they were
// delivered (the second tick), saved so a sender who's offline gets it later (GET /dm/receipts).
export async function ackDms(userId: string, ids: number[]) {
  if (!ids.length) return 0;
  const gone = await db
    .delete(directMessages)
    .where(and(eq(directMessages.recipientId, userId), inArray(directMessages.id, ids)))
    .returning({ id: directMessages.id, senderId: directMessages.senderId });
  const newest = new Map<string, number>();
  for (const g of gone) newest.set(g.senderId, Math.max(newest.get(g.senderId) ?? 0, g.id));
  for (const [senderId, id] of newest) await setReceipt(userId, senderId, { deliveredId: id });
  return gone.length;
}

// Seen ticks: `reader` has `sender`'s messages up to deliveredId on their phone, and has read up to readId. Only ever
// moves forward; the sender hears it live.
export async function setReceipt(reader: string, sender: string, r: { deliveredId?: number; readId?: number }) {
  const d = Math.max(r.deliveredId ?? 0, r.readId ?? 0); // read implies delivered
  const [row] = await db
    .insert(dmReads)
    .values({ userId: reader, peerId: sender, lastReadId: r.readId ?? 0, lastDeliveredId: d })
    .onConflictDoUpdate({
      target: [dmReads.userId, dmReads.peerId],
      set: { lastReadId: sql`greatest(${dmReads.lastReadId}, excluded.last_read_id)`, lastDeliveredId: sql`greatest(${dmReads.lastDeliveredId}, excluded.last_delivered_id)` },
    })
    .returning();
  io.to(userChannel(sender)).emit("dm:receipt", { peerId: reader, deliveredId: row!.lastDeliveredId, readId: row!.lastReadId });
}

export const DM_HOLD_DAYS = 30;
// Messages nobody picked up (phone never came back) don't stay forever.
export async function purgeUndelivered() {
  const gone = await db
    .delete(directMessages)
    .where(lt(directMessages.createdAt, new Date(Date.now() - DM_HOLD_DAYS * 86_400_000)))
    .returning({ id: directMessages.id });
  await db.delete(dmUnsends).where(lt(dmUnsends.createdAt, new Date(Date.now() - DM_HOLD_DAYS * 86_400_000)));
  return gone.length;
}

// System sender for coin notices, shown as Support staff. Its phone fails the E.164 check (+ then 0), so no OTP can ever be
// requested for it, and it has no Google account: nobody can sign in as it. Created on first use; migrate seeds it to
// reserve the name.
const RECHARGE_BOT_PHONE = SYSTEM_PHONE;
export async function rechargeBot() {
  const find = () => db.select().from(users).where(eq(users.phone, RECHARGE_BOT_PHONE));
  const [bot] = await find();
  if (bot) return bot;
  // Insert only when missing: every insert attempt uses up a public id, even when it conflicts.
  await db.insert(users).values({ phone: RECHARGE_BOT_PHONE, displayName: "Recharge Notification", staffRole: "SUPPORT" }).onConflictDoNothing();
  return (await find())[0]!;
}

const STATUS_TEXT = { SUCCESS: "successful", PENDING: "pending", FAILED: "failed" } as const;

// Receipt card from the Recharge Notification account (bypasses the friends-only rule; replies are refused by it).
// The body is the plain-text version for push notifications and older apps; it never names the seller.
export async function notifyCoins(userId: string, notice: CoinNotice) {
  const bot = await rechargeBot();
  const what = notice.kind === "RECHARGE" ? "Recharge" : "Coin top-up";
  const body = `${what} ${STATUS_TEXT[notice.status]}: ${notice.coins} coins${notice.bonus ? ` + ${notice.bonus} bonus` : ""} · ${notice.txnId}`;
  const [msg] = await db.insert(directMessages).values({ senderId: bot.id, recipientId: userId, body, notice }).returning();
  pushDm(msg!, bot);
}
