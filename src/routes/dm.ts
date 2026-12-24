import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { db, isUniqueViolation } from "../db";
import { blocks, directMessages, dmReads, dmUnsends, follows, users, type User } from "../db/schema";
import { json, requireAuth, schemas, type Env } from "../http";
import { io, userChannel } from "../io";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "../services/auth";
import { assertMayEmote, drawEmote, emoteSchema } from "../services/chat";
import { awardDm, cardsFor, relationshipsOf } from "../services/cp";
import { SVIP_PERKS, svipOf } from "../services/svip";
import { ackDms, pushDm, setReceipt } from "../services/dmPush";
import { store, storeAudio } from "./posts";
import { userSummary } from "../services/rooms";
import { assertClean } from "../services/wordFilter";

export const dm = new Hono<Env>();
dm.use("/dm", requireAuth);
dm.use("/dm/*", requireAuth);

// Unread messages to `me`, per sender: anything newer than the last one I opened in that chat.
async function unreadBySender(me: string) {
  const { rows } = await db.execute<{ peer: string; n: number }>(sql`
    select m.sender_id as peer, count(*)::int as n
    from ${directMessages} m
    left join ${dmReads} r on r.user_id = ${me} and r.peer_id = m.sender_id
    where m.recipient_id = ${me} and m.id > coalesce(r.last_read_id, 0)
    group by m.sender_id`);
  return new Map(rows.map((r) => [r.peer, Number(r.n)]));
}

// Everything from `them` up to now counts as read by `me`.
const markRead = (me: string, them: string) =>
  db.execute(sql`
    insert into ${dmReads} (user_id, peer_id, last_read_id)
    select ${me}, ${them}, coalesce(max(id), 0) from ${directMessages} where sender_id = ${them} and recipient_id = ${me}
    on conflict (user_id, peer_id) do update set last_read_id = greatest(${dmReads}.last_read_id, excluded.last_read_id)`);

// ---------- chats live on phones ----------
// Messages waiting for this phone (it was offline, or missed the live event), oldest first, with each sender and any
// CP card. The phone saves them and acks; acked messages are deleted here.
dm.get("/dm/pending", async (c) => {
  const me = c.get("user").id;
  const rows = await db.select().from(directMessages).where(eq(directMessages.recipientId, me)).orderBy(directMessages.id).limit(500);
  const senderIds = [...new Set(rows.map((m) => m.senderId))];
  const [people, cards] = await Promise.all([
    senderIds.length ? db.select(userSummary).from(users).where(inArray(users.id, senderIds)) : [],
    cardsFor(rows.flatMap((m) => (m.cpProposalId ? [m.cpProposalId] : []))),
  ]);
  const byId = new Map(people.map((p) => [p.userId, p]));
  // "Delete for everyone" and edit notes for this phone; both acked as `unsends` in /dm/ack. Edits come in their own
  // list, so an older app (which knows only deletes) never reads an edit as a delete.
  const notes = await db
    .select({ id: dmUnsends.id, messageId: dmUnsends.messageId, from: dmUnsends.peerId, body: dmUnsends.body }) // body set: an edit
    .from(dmUnsends)
    .where(eq(dmUnsends.userId, me))
    .orderBy(dmUnsends.id)
    .limit(500);
  return c.json({
    messages: rows.map((m) => ({
      ...m,
      sender: byId.get(m.senderId) ?? null,
      senderName: byId.get(m.senderId)?.displayName ?? null,
      ...(m.cpProposalId ? { cp: cards.get(m.cpProposalId) ?? null } : {}),
    })),
    unsends: notes.filter((n) => n.body === null).map(({ body: _, ...n }) => n),
    edits: notes.filter((n) => n.body !== null),
  });
});

// Messages I sent that the server still holds (their recipients haven't picked them up yet), with who each went to.
// Lets a phone fill in its own side of chats once (e.g. after the switch to on-phone chats). Nothing is deleted:
// the recipients still need them.
dm.get("/dm/sent", async (c) => {
  const me = c.get("user").id;
  const rows = await db.select().from(directMessages).where(eq(directMessages.senderId, me)).orderBy(directMessages.id).limit(2000);
  const ids = [...new Set(rows.map((m) => m.recipientId))];
  const [people, cards] = await Promise.all([
    ids.length ? db.select(userSummary).from(users).where(inArray(users.id, ids)) : [],
    cardsFor(rows.flatMap((m) => (m.cpProposalId ? [m.cpProposalId] : []))),
  ]);
  const byId = new Map(people.map((p) => [p.userId, p]));
  return c.json({
    messages: rows.map((m) => ({ ...m, recipient: byId.get(m.recipientId) ?? null, ...(m.cpProposalId ? { cp: cards.get(m.cpProposalId) ?? null } : {}) })),
  });
});

// This phone has saved these messages (and applied these delete notes): the server forgets them.
dm.post("/dm/ack", async (c) => {
  const me = c.get("user").id;
  const b = await json(
    c,
    z.object({ ids: z.array(z.number().int().positive()).max(500).default([]), unsends: z.array(z.number().int().positive()).max(500).optional() }),
  );
  if (b.unsends?.length) await db.delete(dmUnsends).where(and(eq(dmUnsends.userId, me), inArray(dmUnsends.id, b.unsends)));
  return c.json({ deleted: await ackDms(me, b.ids) });
});

// Delete for everyone: my message `id` in the chat with `to`. The server's copy goes if `to` hasn't picked it up yet,
// and `to`'s phone is told to remove it, now if it's online, else when it next syncs. Phones only remove a message the
// asker really sent, so naming someone else's message does nothing. (Delete for me is on the phone alone.)
dm.post("/dm/messages/:id/unsend", async (c) => {
  const me = c.get("user").id;
  const id = z.coerce.number().int().positive().parse(c.req.param("id"));
  const { to } = await json(c, z.object({ to: schemas.uuid }));
  if (to === me) throw new AppError("CANNOT_TARGET_SELF", 400);
  rateLimit(`dmUnsend:${me}`, 30, 60_000);
  await db.delete(directMessages).where(and(eq(directMessages.id, id), eq(directMessages.senderId, me)));
  await db.insert(dmUnsends).values({ userId: to, peerId: me, messageId: id });
  // Live: their phone, and my own other sessions.
  io.to(userChannel(to)).to(userChannel(me)).emit("dm:deleted", { id, from: me, to });
  return c.json({ ok: true });
});

// Edit my text message `id` in the chat with `to`: like unsend, the server's copy changes if `to` hasn't picked it up
// yet, and `to`'s phone is told the new text (now or at its next sync). Phones only apply it to a text message the
// asker really sent. How long a message stays editable is the phone's rule.
dm.post("/dm/messages/:id/edit", async (c) => {
  const me = c.get("user").id;
  const id = z.coerce.number().int().positive().parse(c.req.param("id"));
  const { to, body } = await json(c, z.object({ to: schemas.uuid, body: z.string().trim().min(1).max(1000) }));
  if (to === me) throw new AppError("CANNOT_TARGET_SELF", 400);
  rateLimit(`dmEdit:${me}`, 30, 60_000);
  await assertClean(c.get("user"), "DM", body);
  await db.update(directMessages).set({ body }).where(and(eq(directMessages.id, id), eq(directMessages.senderId, me)));
  await db.insert(dmUnsends).values({ userId: to, peerId: me, messageId: id, body });
  io.to(userChannel(to)).to(userChannel(me)).emit("dm:edited", { id, from: me, to, body });
  return c.json({ ok: true });
});

// Total unread, for the badge on the Messages button (room bar, tabs).
dm.get("/dm/unread", async (c) => {
  const by = await unreadBySender(c.get("user").id);
  return c.json({ count: [...by.values()].reduce((a, b) => a + b, 0) });
});

// Inbox: one row per person I've messaged with, newest conversation first, with the last message and unread count.
dm.get("/dm", async (c) => {
  const me = c.get("user").id;
  const latest = await db.execute<{ peer: string; id: string }>(sql`
    select distinct on (peer) peer, id from (
      select case when ${directMessages.senderId} = ${me} then ${directMessages.recipientId} else ${directMessages.senderId} end as peer, ${directMessages.id} as id
      from ${directMessages} where ${directMessages.senderId} = ${me} or ${directMessages.recipientId} = ${me}
    ) t order by peer, id desc`);
  const ids = latest.rows.map((r) => Number(r.id));
  if (!ids.length) return c.json({ conversations: [] });
  const [msgs, people, cps, unread] = await Promise.all([
    db.select().from(directMessages).where(inArray(directMessages.id, ids)).orderBy(desc(directMessages.id)),
    db.select(userSummary).from(users).where(inArray(users.id, latest.rows.map((r) => r.peer))),
    relationshipsOf(me),
    unreadBySender(me),
  ]);
  const byId = new Map(people.map((u) => [u.userId, u]));
  // CP with this person, if any: type, how long, and its level.
  const cpWith = new Map(cps.map((r) => [r.user.userId, { type: r.type, label: r.label, since: r.since, level: r.level }]));
  return c.json({
    conversations: msgs.map((m) => {
      const peer = m.senderId === me ? m.recipientId : m.senderId;
      return { user: byId.get(peer)!, lastMessage: m, cp: cpWith.get(peer) ?? null, unread: unread.get(peer) ?? 0 };
    }),
  });
});

const between = (a: string, b: string) =>
  or(
    and(eq(directMessages.senderId, a), eq(directMessages.recipientId, b)),
    and(eq(directMessages.senderId, b), eq(directMessages.recipientId, a)),
  );

const other = (c: { req: { param: (k: "userId") => string } }, me: string) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  if (id === me) throw new AppError("CANNOT_TARGET_SELF", 400);
  return id;
};
// Seen ticks for my messages, per person: how far they got (delivered) and read.
dm.get("/dm/receipts", async (c) => {
  const me = c.get("user").id;
  const rows = await db.select({ peerId: dmReads.userId, deliveredId: dmReads.lastDeliveredId, readId: dmReads.lastReadId }).from(dmReads).where(eq(dmReads.peerId, me));
  return c.json({ receipts: rows });
});

dm.get("/dm/:userId", async (c) => {
  const me = c.get("user").id;
  const them = other(c, me);
  const q = schemas.numericPage.parse(c.req.query());
  const rows = await db
    .select()
    .from(directMessages)
    .where(and(between(me, them), q.cursor ? lt(directMessages.id, q.cursor) : undefined))
    .orderBy(desc(directMessages.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  if (!q.cursor) await markRead(me, them); // opening the chat reads it
  const [cards, cps] = await Promise.all([cardsFor(page.flatMap((m) => (m.cpProposalId ? [m.cpProposalId] : []))), relationshipsOf(me)]);
  const cp = cps.find((r) => r.user.userId === them);
  return c.json({
    messages: page.map((m) => (m.cpProposalId ? { ...m, cp: cards.get(m.cpProposalId) ?? null } : m)),
    nextCursor: rows.length > q.limit ? String(page.at(-1)!.id) : null,
    cp: cp ? { type: cp.type, label: cp.label, since: cp.since, level: cp.level } : null, // your CP with them, for the chat header
  });
});

// The chat is open (or a new message arrived in it). lastId: the newest of their messages this phone has, so the
// sender's blue ticks reach it (messages leave the server once delivered, so it can't work that out itself).
dm.post("/dm/:userId/read", async (c) => {
  const me = c.get("user").id;
  const them = other(c, me);
  const b = await json(c, z.object({ lastId: z.number().int().positive().optional() })).catch(() => ({ lastId: undefined }));
  await markRead(me, them);
  if (b.lastId) await setReceipt(me, them, { readId: b.lastId });
  return c.json({ ok: true });
});


// Anyone can text anyone, never across a block in either direction. Photos and voice messages need friends (mutual
// follows), and so does anything to an SVIP4+ person who switched on friends-only messages (Settings > Privacy).
async function assertCanMessage(user: User, them: string, media = false) {
  assertCanParticipate(user);
  rateLimit(`dm:${user.id}`, 20, 10_000);
  // Block first: a block also removes the follows, and "blocked" is the reason that matters.
  const [blocked] = await db
    .select({ a: blocks.blockerId })
    .from(blocks)
    .where(or(and(eq(blocks.blockerId, user.id), eq(blocks.blockedId, them)), and(eq(blocks.blockerId, them), eq(blocks.blockedId, user.id))));
  if (blocked) throw new AppError("BLOCKED", 403, "You can't message this person");
  const [to] = await db.select({ dmFriendsOnly: users.dmFriendsOnly }).from(users).where(eq(users.id, them));
  const friendsOnly = !!to?.dmFriendsOnly && (await svipOf(them)) >= SVIP_PERKS.dmFriendsOnly; // the setting lapses with the tier
  if (!media && !friendsOnly) return;
  const pairs = await db
    .select({ a: follows.followerId })
    .from(follows)
    .where(or(and(eq(follows.followerId, user.id), eq(follows.followedId, them)), and(eq(follows.followerId, them), eq(follows.followedId, user.id))));
  if (pairs.length < 2)
    throw new AppError("NOT_FRIENDS", 403, friendsOnly ? "They only take messages from friends (you follow each other)" : "Photos and voice messages are for friends (you follow each other)");
}

const upload = z.string().regex(/^\/v1\/uploads\/[\w.-]+$/, "Not one of our files");

dm.post("/dm/:userId", async (c) => {
  const user = c.get("user");
  const them = other(c, user.id);
  const b = await json(
    c,
    z.object({
      body: z.string().trim().min(1).max(1000),
      clientMessageId: z.string().min(1).max(64),
      // Swipe-to-reply: the answered message, as a short snippet (the server doesn't keep chats).
      replyTo: z.object({ id: z.number().int().positive(), senderId: schemas.uuid, body: z.string().max(200) }).optional(),
      // Forwarding a photo or voice message: its file, already on our server.
      forwarded: z.boolean().optional(),
      imageUrl: upload.optional(),
      audioUrl: upload.optional(),
      audioMs: z.number().int().min(300).max(65_000).optional(),
    }),
  );
  await assertCanMessage(user, them, !!(b.imageUrl || b.audioUrl)); // a forwarded photo or voice message counts as media
  await assertClean(user, "DM", b.body, b.replyTo?.body);
  const payload = b.replyTo || b.forwarded ? { ...(b.replyTo && { reply: b.replyTo }), ...(b.forwarded && { forwarded: true as const }) } : null;
  const media = b.imageUrl ? { imageUrl: b.imageUrl } : b.audioUrl ? { audioUrl: b.audioUrl, audioMs: b.audioMs ?? null } : {};
  return deliver(c, { senderId: user.id, recipientId: them, body: b.body, clientMessageId: b.clientMessageId, payload, ...media });
});

// An animated emote, the same ones (and level/SVIP rules) as room chat; dice, roller and coin are drawn here.
dm.post("/dm/:userId/emote", async (c) => {
  const user = c.get("user");
  const them = other(c, user.id);
  const b = await json(c, emoteSchema);
  await assertCanMessage(user, them);
  await assertMayEmote(user, b.emote);
  const prior = await priorMessage(user.id, b.clientMessageId);
  if (prior) return c.json(prior, 200); // retry: keep the first roll
  const { body, result } = drawEmote(b.emote);
  return deliver(c, { senderId: user.id, recipientId: them, body, payload: { emote: b.emote, result }, clientMessageId: b.clientMessageId });
});

// A photo (multipart: "file" JPEG/PNG, "clientMessageId"). Same rules as text; stored like post photos.
dm.post("/dm/:userId/image", async (c) => {
  const user = c.get("user");
  const them = other(c, user.id);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  const clientMessageId = z.string().min(1).max(64).parse(form?.get("clientMessageId"));
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  await assertCanMessage(user, them, true);
  const prior = await priorMessage(user.id, clientMessageId);
  if (prior) return c.json(prior, 200); // retry: don't store the photo twice
  const { name } = await store(file, ["image"]);
  return deliver(c, { senderId: user.id, recipientId: them, body: "📷 Photo", imageUrl: `/v1/uploads/${name}`, clientMessageId });
});

// A voice message: an M4A recorded on the phone (up to a minute), with its length in ms.
dm.post("/dm/:userId/voice", async (c) => {
  const user = c.get("user");
  const them = other(c, user.id);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  const clientMessageId = z.string().min(1).max(64).parse(form?.get("clientMessageId"));
  const audioMs = z.coerce.number().int().min(300).max(65_000).parse(form?.get("durationMs"));
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Record a voice message");
  if (file.size > 3 * 1024 * 1024) throw new AppError("MEDIA_TOO_LARGE", 413, "Voice message is too long");
  await assertCanMessage(user, them, true);
  const prior = await priorMessage(user.id, clientMessageId);
  if (prior) return c.json(prior, 200); // retry: don't store it twice
  const name = await storeAudio(file);
  return deliver(c, { senderId: user.id, recipientId: them, body: "🎤 Voice message", audioUrl: `/v1/uploads/${name}`, audioMs, clientMessageId });
});

const priorMessage = async (senderId: string, clientMessageId: string) =>
  (await db.select().from(directMessages).where(and(eq(directMessages.senderId, senderId), eq(directMessages.clientMessageId, clientMessageId))))[0];

async function deliver(c: Context<Env>, values: typeof directMessages.$inferInsert) {
  const { senderId: me, recipientId: them } = values;
  let msg;
  try {
    [msg] = await db.insert(directMessages).values(values).returning();
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Retry of a message we already stored.
    return c.json(await priorMessage(me, values.clientMessageId!), 200);
  }
  // Live delivery to both sides (the sender may have the chat open on another device).
  pushDm(msg!, c.get("user"));
  await awardDm(me, them).catch(() => {}); // CP level points; never fails the message
  return c.json(msg, 201);
}
