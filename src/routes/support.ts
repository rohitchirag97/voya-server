import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, sql, type SQL } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { db, isUniqueViolation } from "../db";
import { directMessages, supportMessages, supportTags, supportThreads, users, type User } from "../db/schema";
import { pushDm } from "../services/dmPush";
import { json, requireAuth, schemas, type Env } from "../http";
import { can, staffWith } from "../services/roles";
import { io, userChannel } from "../io";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { store } from "./posts";
import { userSummary } from "../services/rooms";
import { svipOf } from "../services/svip";

// Support chats pinned in every inbox. A user writes to a desk; whichever staff member is free answers, and the user
// sees the reply as "<desk name> (<staff name>)". GENERAL: every user; any staff role answers. SVIP: users with an active
// SVIP (the chat disappears when it ends; its history comes back if they're SVIP again); owner and admins answer.
// Unlike DMs these stay on the server, so every staff member sees the whole conversation.
export const support = new Hono<Env>();
support.use("/support/*", requireAuth);
support.use("/support", requireAuth);
support.use("/support-desk/*", requireAuth);
support.use("/support-desk", requireAuth);

type Desk = "GENERAL" | "SVIP";
const DESK_NAME: Record<Desk, string> = { GENERAL: "VoyaLive Support", SVIP: "SVIP Support" };
// Who answers each desk: staff whose role has its switch (admin panel > Roles).
const DESK_PERM = { GENERAL: "support.general", SVIP: "support.svip" } as const;
const deskParam = z.enum(["general", "svip"]).transform((d) => d.toUpperCase() as Desk);
const PAGE = 50;

const canAnswer = (user: User, desk: Desk) => can(user, DESK_PERM[desk]);
const isTagged = async (userId: string, threadId: string) =>
  !!(await db.$count(supportTags, and(eq(supportTags.threadId, threadId), eq(supportTags.userId, userId))));
async function assertCanWrite(user: User, desk: Desk) {
  if (desk === "SVIP" && !((await svipOf(user.id)) > 0)) throw new AppError("SVIP_ONLY", 403, "SVIP Support is for SVIP members");
}

// Messages with the sender's name (staff names show on their replies).
async function messagesOf(threadId: string, cursor?: number) {
  const rows = await db
    .select({ message: supportMessages, senderName: users.displayName })
    .from(supportMessages)
    .innerJoin(users, eq(users.id, supportMessages.senderId))
    .where(and(eq(supportMessages.threadId, threadId), cursor ? lt(supportMessages.id, cursor) : undefined))
    .orderBy(desc(supportMessages.id))
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE).map((r) => ({ ...r.message, senderName: r.senderName }));
  return { messages: page, nextCursor: rows.length > PAGE ? String(page.at(-1)!.id) : null };
}

// Live: to the user (all their phones) and to every staff member who answers that desk.
async function announce(thread: typeof supportThreads.$inferSelect, message: typeof supportMessages.$inferSelect, sender: User) {
  const [staff, tagged] = await Promise.all([
    staffWith(DESK_PERM[thread.desk]),
    db.select({ id: supportTags.userId }).from(supportTags).where(eq(supportTags.threadId, thread.id)),
  ]);
  const event = { desk: thread.desk, deskName: DESK_NAME[thread.desk], threadId: thread.id, userId: thread.userId, message: { ...message, senderName: sender.displayName } };
  let to = io.to(userChannel(thread.userId));
  for (const s of [...staff, ...tagged]) to = to.to(userChannel(s.id));
  to.emit("support:new", event);
}

async function post(c: Context<Env>, thread: typeof supportThreads.$inferSelect, fromStaff: boolean, values: { body: string; imageUrl?: string; clientMessageId: string }) {
  const user = c.get("user");
  rateLimit(`support:${user.id}`, 20, 10_000);
  let msg;
  try {
    [msg] = await db.insert(supportMessages).values({ threadId: thread.id, senderId: user.id, fromStaff, ...values }).returning();
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const [prior] = await db.select().from(supportMessages).where(and(eq(supportMessages.senderId, user.id), eq(supportMessages.clientMessageId, values.clientMessageId)));
    return c.json({ ...prior!, senderName: user.displayName }, 200); // a retry
  }
  await db
    .update(supportThreads)
    .set({ open: !fromStaff, lastMessageAt: msg!.createdAt, ...(fromStaff && { lastStaffId: user.id }), ...(!fromStaff && { userLastReadId: msg!.id, resolvedAt: null, resolvedBy: null }) })
    .where(eq(supportThreads.id, thread.id));
  await announce(thread, msg!, user);
  return c.json({ ...msg!, senderName: user.displayName }, 201);
}

const text = z.object({ body: z.string().trim().min(1).max(1000), clientMessageId: z.string().min(1).max(64) });
async function photo(c: Context<Env>) {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  const clientMessageId = z.string().min(1).max(64).parse(form?.get("clientMessageId"));
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  const { name } = await store(file, ["image"]);
  return { body: "📷 Photo", imageUrl: `/v1/uploads/${name}`, clientMessageId };
}

// ---------- users ----------

async function myThread(user: User, desk: Desk) {
  await db.insert(supportThreads).values({ userId: user.id, desk, open: false }).onConflictDoNothing();
  const [t] = await db.select().from(supportThreads).where(and(eq(supportThreads.userId, user.id), eq(supportThreads.desk, desk)));
  return t!;
}

// The pinned chats for my inbox: General always, SVIP while I'm SVIP; each with its last message and my unread count.
support.get("/support", async (c) => {
  const user = c.get("user");
  const desks: Desk[] = (await svipOf(user.id)) > 0 ? ["GENERAL", "SVIP"] : ["GENERAL"];
  const threads = await db.select().from(supportThreads).where(and(eq(supportThreads.userId, user.id), inArray(supportThreads.desk, desks)));
  const chats = await Promise.all(
    desks.map(async (desk) => {
      const t = threads.find((x) => x.desk === desk);
      if (!t) return { desk, name: DESK_NAME[desk], lastMessage: null, unread: 0 };
      const [last] = await db.select().from(supportMessages).where(eq(supportMessages.threadId, t.id)).orderBy(desc(supportMessages.id)).limit(1);
      const [row] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(supportMessages)
        .where(and(eq(supportMessages.threadId, t.id), eq(supportMessages.fromStaff, true), gt(supportMessages.id, t.userLastReadId)));
      return { desk, name: DESK_NAME[desk], lastMessage: last ?? null, unread: row?.n ?? 0 };
    }),
  );
  return c.json({ chats });
});

// My conversation with a desk, newest first; the first page marks staff replies read.
support.get("/support/:desk/messages", async (c) => {
  const user = c.get("user");
  const desk = deskParam.parse(c.req.param("desk"));
  await assertCanWrite(user, desk);
  const thread = await myThread(user, desk);
  const q = schemas.numericPage.parse(c.req.query());
  const page = await messagesOf(thread.id, q.cursor);
  if (!q.cursor && page.messages[0])
    await db.update(supportThreads).set({ userLastReadId: sql`greatest(${supportThreads.userLastReadId}, ${page.messages[0].id})` }).where(eq(supportThreads.id, thread.id));
  return c.json({ ...page, name: DESK_NAME[desk] });
});

support.post("/support/:desk/messages", async (c) => {
  const user = c.get("user");
  const desk = deskParam.parse(c.req.param("desk"));
  const b = await json(c, text);
  await assertCanWrite(user, desk);
  return post(c, await myThread(user, desk), false, b);
});

support.post("/support/:desk/image", async (c) => {
  const user = c.get("user");
  const desk = deskParam.parse(c.req.param("desk"));
  await assertCanWrite(user, desk);
  return post(c, await myThread(user, desk), false, await photo(c));
});

// ---------- staff ----------

// The desks this staff member answers, with how many conversations wait on each.
support.get("/support-desk", async (c) => {
  const user = c.get("user");
  const desks: Desk[] = [];
  for (const d of ["GENERAL", "SVIP"] as Desk[]) if (await canAnswer(user, d)) desks.push(d);
  const tagged = await db.$count(supportTags, eq(supportTags.userId, user.id));
  if (!desks.length && !tagged) throw new AppError("FORBIDDEN", 403, "Not allowed");
  const open = !desks.length ? [] : await db
    .select({ desk: supportThreads.desk, n: sql<number>`count(*)::int` })
    .from(supportThreads)
    .where(and(inArray(supportThreads.desk, desks), eq(supportThreads.open, true)))
    .groupBy(supportThreads.desk);
  return c.json({ desks: desks.map((d) => ({ desk: d, name: DESK_NAME[d], open: open.find((o) => o.desk === d)?.n ?? 0 })), tagged });
});

// One desk's conversations: waiting ones first, then newest. Each with the user, the last message and who answered last.
// Conversations I was tagged in, on any desk, the same way.
support.get("/support-desk/tagged", async (c) => {
  const mine = db.select({ id: supportTags.threadId }).from(supportTags).where(eq(supportTags.userId, c.get("user").id));
  return c.json(await threadList(inArray(supportThreads.id, mine), c.req.query("status")));
});

// Officials I can tag into a conversation: everyone with a staff role but me.
support.get("/support-desk/officials", async (c) => {
  const user = c.get("user");
  if (!user.staffRole) throw new AppError("FORBIDDEN", 403, "Not allowed");
  const officials = await db.select(userSummary).from(users).where(and(isNotNull(users.staffRole), ne(users.id, user.id))).orderBy(users.displayName).limit(300);
  return c.json({ officials });
});

support.get("/support-desk/:desk", async (c) => {
  const user = c.get("user");
  const desk = deskParam.parse(c.req.param("desk"));
  if (!(await canAnswer(user, desk))) throw new AppError("FORBIDDEN", 403, "Not allowed");
  return c.json(await threadList(eq(supportThreads.desk, desk), c.req.query("status")));
});

// Tickets: status "resolved" lists the resolved ones, anything else the active ones (waiting first, then answered).
type Status = "WAITING" | "ANSWERED" | "RESOLVED";
const statusOf = (t: typeof supportThreads.$inferSelect): Status => (t.resolvedAt ? "RESOLVED" : t.open ? "WAITING" : "ANSWERED");
async function threadList(where: SQL, status?: string) {
  const threads = await db
    .select()
    .from(supportThreads)
    .where(and(where, status === "resolved" ? isNotNull(supportThreads.resolvedAt) : isNull(supportThreads.resolvedAt)))
    .orderBy(desc(supportThreads.open), desc(supportThreads.lastMessageAt))
    .limit(200);
  const ids = threads.map((t) => t.id);
  if (!ids.length) return { threads: [] };
  const people = [...new Set(threads.flatMap((t) => [t.userId, ...(t.lastStaffId ? [t.lastStaffId] : []), ...(t.resolvedBy ? [t.resolvedBy] : [])]))];
  const [who, lasts] = await Promise.all([
    db.select(userSummary).from(users).where(inArray(users.id, people)),
    db.execute<{ thread_id: string; body: string; from_staff: boolean }>(sql`
      select distinct on (thread_id) thread_id, body, from_staff from ${supportMessages}
      where thread_id in ${ids} order by thread_id, id desc`),
  ]);
  const byId = new Map(who.map((u) => [u.userId, u]));
  const last = new Map(lasts.rows.map((r) => [r.thread_id, r]));
  return {
    threads: threads
      .filter((t) => last.has(t.id)) // opened but never written in
      .map((t) => ({
        threadId: t.id,
        desk: t.desk,
        user: byId.get(t.userId)!,
        open: t.open,
        status: statusOf(t),
        resolvedBy: t.resolvedBy ? (byId.get(t.resolvedBy)?.displayName ?? null) : null,
        lastMessageAt: t.lastMessageAt,
        lastMessage: { body: last.get(t.id)!.body, fromStaff: last.get(t.id)!.from_staff },
        lastStaff: t.lastStaffId ? (byId.get(t.lastStaffId)?.displayName ?? null) : null,
      })),
  };
}

async function staffThread(c: Context<Env>) {
  const [t] = await db.select().from(supportThreads).where(eq(supportThreads.id, schemas.uuid.parse(c.req.param("threadId"))));
  if (!t) throw new AppError("NOT_FOUND", 404, "No such conversation");
  if (!(await canAnswer(c.get("user"), t.desk)) && !(await isTagged(c.get("user").id, t.id))) throw new AppError("FORBIDDEN", 403, "Not allowed");
  return t;
}

support.get("/support-desk/threads/:threadId", async (c) => {
  const t = await staffThread(c);
  const q = schemas.numericPage.parse(c.req.query());
  const [[user], tags] = await Promise.all([
    db.select(userSummary).from(users).where(eq(users.id, t.userId)),
    db.select(userSummary).from(supportTags).innerJoin(users, eq(users.id, supportTags.userId)).where(eq(supportTags.threadId, t.id)),
  ]);
  const [resolver] = t.resolvedBy ? await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, t.resolvedBy)) : [];
  return c.json({ ...(await messagesOf(t.id, q.cursor)), user, desk: t.desk, name: DESK_NAME[t.desk], open: t.open, status: statusOf(t), resolvedBy: resolver?.displayName ?? null, tags });
});

// Mark the ticket resolved (the user is told, and writing again reopens it) or reopen it.
support.post("/support-desk/threads/:threadId/resolve", async (c) => {
  const t = await staffThread(c);
  const me = c.get("user");
  const { resolved } = await json(c, z.object({ resolved: z.boolean() }));
  if (resolved && !t.resolvedAt)
    await post(c, t, true, { body: "✅ Marked as resolved. If you still need help, just write here and we'll pick it up again.", clientMessageId: `resolve:${t.id}:${Date.now()}` });
  await db
    .update(supportThreads)
    .set(resolved ? { resolvedAt: t.resolvedAt ?? new Date(), resolvedBy: t.resolvedBy ?? me.id, open: false } : { resolvedAt: null, resolvedBy: null })
    .where(eq(supportThreads.id, t.id));
  return c.json({ status: resolved ? "RESOLVED" : t.open ? "WAITING" : "ANSWERED" });
});

// Tag officials into this conversation (several at once): they can read and answer it, it shows under Tagged on their
// Support desk, and each gets a message from me pointing to it. The user isn't told. Tagging someone again does nothing.
support.post("/support-desk/threads/:threadId/tags", async (c) => {
  const t = await staffThread(c);
  const me = c.get("user");
  const b = await json(c, z.object({ userIds: z.array(schemas.uuid).min(1).max(20) }));
  rateLimit(`supportTag:${me.id}`, 30, 60_000);
  const officials = await db.select({ id: users.id }).from(users).where(and(inArray(users.id, b.userIds), isNotNull(users.staffRole), ne(users.id, me.id)));
  if (officials.length !== new Set(b.userIds.filter((id) => id !== me.id)).size || !officials.length) throw new AppError("NOT_OFFICIAL", 400, "You can only tag other officials");
  const added = await db.insert(supportTags).values(officials.map((o) => ({ threadId: t.id, userId: o.id, taggedBy: me.id }))).onConflictDoNothing().returning({ userId: supportTags.userId });
  if (added.length) {
    const [who] = await db.select({ displayName: users.displayName, publicId: users.publicId }).from(users).where(eq(users.id, t.userId));
    const body = `🏷 I tagged you in a ${DESK_NAME[t.desk]} chat with ${who?.displayName ?? "a user"} (ID ${who?.publicId}). Open Messages → Support desk → Tagged.`;
    const msgs = await db.insert(directMessages).values(added.map((a) => ({ senderId: me.id, recipientId: a.userId, body }))).returning();
    for (const m of msgs) pushDm(m, me);
  }
  return c.json({ tagged: added.map((a) => a.userId) });
});

support.post("/support-desk/threads/:threadId/messages", async (c) => {
  const t = await staffThread(c);
  return post(c, t, true, await json(c, text));
});

support.post("/support-desk/threads/:threadId/image", async (c) => {
  const t = await staffThread(c);
  return post(c, t, true, await photo(c));
});
