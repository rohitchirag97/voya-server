import { and, asc, desc, eq, gte, ilike, ne, or, sql } from "drizzle-orm";
import { sendPush } from "./push";
import { db, isUniqueViolation, type Tx } from "../db";
import { blocks, directMessages, families, familyJoinRequests, familyMembers, familyMessages, follows, giftTransactions, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { pushDm } from "./dmPush";
import { io, userChannel } from "../io";
import { userSummary } from "./rooms";
import { familyStanding, syncFamilyRewards } from "./familyLevels";

export const FAMILY_PRICE = 50_000; // coins to create a family; not refunded on disband

type Role = (typeof familyMembers.$inferSelect)["role"];
const inFamily = () => new AppError("ALREADY_IN_FAMILY", 409, "You are already in a family. Leave it first");

// Contribution = coins spent on gifts this India calendar month, counted only since joining this family.
const monthStart = sql`(date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
const contribution = sql<number>`coalesce(sum(${giftTransactions.coinsDebited}), 0)::float8`;
const giftsSinceJoining = and(eq(giftTransactions.senderId, familyMembers.userId), sql`${giftTransactions.createdAt} >= greatest(${familyMembers.joinedAt}, ${monthStart})`);

async function roleIn(familyId: string, userId: string): Promise<Role | null> {
  const [m] = await db.select({ role: familyMembers.role, familyId: familyMembers.familyId }).from(familyMembers).where(eq(familyMembers.userId, userId));
  return m?.familyId === familyId ? m.role : null;
}

const memberCount = sql<number>`(select count(*)::int from ${familyMembers} m where m.family_id = ${families.id})`;
export const FAMILY_MAX_MEMBERS = 500;

export async function myFamily(userId: string) {
  const [row] = await db
    .select({ familyId: families.id, code: families.code, name: families.name, imageUrl: families.imageUrl, members: memberCount, role: familyMembers.role })
    .from(familyMembers)
    .innerJoin(families, eq(families.id, familyMembers.familyId))
    .where(eq(familyMembers.userId, userId));
  const family = row ? { ...row, maxMembers: (await familyStanding(row.familyId)).level.maxMembers } : null;
  return { family, createPrice: FAMILY_PRICE };
}

// Pay once, become owner. The member row's primary key stops anyone already in a family.
export async function create(user: User, name: string) {
  assertCanParticipate(user);
  rateLimit(`familyCreate:${user.id}`, 5, 60_000);
  try {
    return await db.transaction(async (tx) => {
      const [wallet] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} - ${FAMILY_PRICE}`, version: sql`${walletAccounts.version} + 1` })
        .where(and(eq(walletAccounts.userId, user.id), gte(walletAccounts.balance, FAMILY_PRICE)))
        .returning();
      if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402);
      const [f] = await tx.insert(families).values({ name, ownerId: user.id }).returning();
      await tx.insert(familyMembers).values({ userId: user.id, familyId: f!.id, role: "OWNER" });
      await tx.insert(walletLedger).values({ userId: user.id, entryType: "FAMILY_CREATE", amount: -FAMILY_PRICE, referenceType: "FAMILY", referenceId: f!.id });
      return { familyId: f!.id, balance: wallet.balance };
    });
  } catch (e) {
    throw isUniqueViolation(e) ? inFamily() : e;
  }
}

// Biggest families first; `q` filters by name.
export function list(q?: string) {
  return db
    .select({ familyId: families.id, name: families.name, imageUrl: families.imageUrl, members: sql<number>`count(${familyMembers.userId})::int` })
    .from(families)
    .innerJoin(familyMembers, eq(familyMembers.familyId, families.id))
    .where(q ? ilike(families.name, `%${q.replace(/[\\%_]/g, "\\$&")}%`) : undefined)
    .groupBy(families.id)
    .orderBy(desc(sql`count(${familyMembers.userId})`), asc(families.createdAt))
    .limit(50);
}

// The family with its members, top monthly contributors first.
export async function detail(viewerId: string, familyId: string) {
  const [f] = await db.select().from(families).where(eq(families.id, familyId));
  if (!f) throw new AppError("FAMILY_NOT_FOUND", 404);
  const members = await db
    .select({ ...userSummary, publicId: users.publicId, role: familyMembers.role, joinedAt: familyMembers.joinedAt, contribution })
    .from(familyMembers)
    .innerJoin(users, eq(users.id, familyMembers.userId))
    .leftJoin(giftTransactions, giftsSinceJoining)
    .where(eq(familyMembers.familyId, familyId))
    .groupBy(familyMembers.userId, users.id)
    .orderBy(desc(contribution), asc(familyMembers.joinedAt));
  const myRole = members.find((m) => m.userId === viewerId)?.role ?? null;
  const waiting = db
    .select({ ...userSummary, publicId: users.publicId, requestedAt: familyJoinRequests.createdAt })
    .from(familyJoinRequests)
    .innerJoin(users, eq(users.id, familyJoinRequests.userId))
    .where(eq(familyJoinRequests.familyId, familyId))
    .orderBy(asc(familyJoinRequests.createdAt));
  const { level, next, rank, points } = await familyStanding(familyId);
  return {
    family: { familyId: f.id, code: f.code, name: f.name, imageUrl: f.imageUrl, ownerId: f.ownerId, createdAt: f.createdAt, joinApproval: f.joinApproval, monthTotal: members.reduce((s, m) => s + m.contribution, 0) },
    // This month's level (points = monthTotal), the next step to reach (null at the top), and the rank among all families.
    standing: { points, rank, level: { level: level.level, tier: level.tier, step: level.step, minPoints: level.minPoints, maxMembers: level.maxMembers, maxAdmins: level.maxAdmins, maxCoOwners: level.maxCoOwners, art: level.art }, next: next && { level: next.level, tier: next.tier, step: next.step, minPoints: next.minPoints } },
    members,
    myRole,
    // Managers see who is waiting; everyone else only whether they themselves asked.
    requests: myRole && myRole !== "MEMBER" ? await waiting : [],
    requested: !myRole && !!(await db.select({ u: familyJoinRequests.userId }).from(familyJoinRequests).where(and(eq(familyJoinRequests.familyId, familyId), eq(familyJoinRequests.userId, viewerId)))).length,
  };
}

// The family row is locked while counting, so two people joining at once can't pass the limit. The limit comes from
// this month's family level (never above FAMILY_MAX_MEMBERS); members already in stay when it drops.
async function addMember(tx: Tx, familyId: string, userId: string) {
  const [f] = await tx.select({ id: families.id }).from(families).where(eq(families.id, familyId)).for("update");
  if (!f) throw new AppError("FAMILY_NOT_FOUND", 404);
  const max = Math.min(FAMILY_MAX_MEMBERS, (await familyStanding(familyId)).level.maxMembers);
  const [c] = await tx.select({ n: sql<number>`count(*)::int` }).from(familyMembers).where(eq(familyMembers.familyId, familyId));
  if ((c?.n ?? 0) >= max) throw new AppError("FAMILY_FULL", 409, `This family is full (${max} members at its level)`);
  await tx.insert(familyMembers).values({ userId, familyId });
  await tx.delete(familyJoinRequests).where(eq(familyJoinRequests.userId, userId)); // in a family now: other requests are moot
}

// Joins straight away, or (approval on, and not invited) leaves a request for the owner/admins.
export async function join(user: User, familyId: string): Promise<{ joined: true } | { requested: true }> {
  assertCanParticipate(user);
  const [f] = await db.select({ joinApproval: families.joinApproval }).from(families).where(eq(families.id, familyId));
  if (!f) throw new AppError("FAMILY_NOT_FOUND", 404);
  if (f.joinApproval) {
    const [invited] = await db
      .select({ id: directMessages.id })
      .from(directMessages)
      .where(and(eq(directMessages.recipientId, user.id), eq(directMessages.familyId, familyId)))
      .limit(1);
    if (!invited) {
      const [theirs] = await db.select({ familyId: familyMembers.familyId }).from(familyMembers).where(eq(familyMembers.userId, user.id));
      if (theirs) throw inFamily();
      rateLimit(`familyRequest:${user.id}`, 20, 60_000);
      await db.insert(familyJoinRequests).values({ familyId, userId: user.id }).onConflictDoNothing();
      return { requested: true };
    }
  }
  try {
    await db.transaction((tx) => addMember(tx, familyId, user.id));
  } catch (e) {
    throw isUniqueViolation(e) ? inFamily() : e;
  }
  await syncFamilyRewards(familyId); // this month's level rewards for the newcomer
  return { joined: true };
}

export async function cancelRequest(user: User, familyId: string) {
  await db.delete(familyJoinRequests).where(and(eq(familyJoinRequests.familyId, familyId), eq(familyJoinRequests.userId, user.id)));
}

// Owner or admin.
// Owner or admin renames the family (same rule as creating one: 2 to 20 characters).
export async function rename(user: User, familyId: string, name: string) {
  await assertManager(user, familyId);
  await db.update(families).set({ name }).where(eq(families.id, familyId));
}

export async function setJoinApproval(user: User, familyId: string, on: boolean) {
  await assertManager(user, familyId);
  await db.update(families).set({ joinApproval: on }).where(eq(families.id, familyId));
  return { joinApproval: on };
}

// Owner or admin accepts or turns down a waiting request.
export async function answerRequest(user: User, familyId: string, userId: string, accept: boolean) {
  await assertManager(user, familyId);
  const mine = and(eq(familyJoinRequests.familyId, familyId), eq(familyJoinRequests.userId, userId));
  if (!accept) return void (await db.delete(familyJoinRequests).where(mine));
  try {
    await db.transaction(async (tx) => {
      const [req] = await tx.delete(familyJoinRequests).where(mine).returning();
      if (!req) throw new AppError("REQUEST_NOT_FOUND", 404, "That request is gone");
      await addMember(tx, familyId, userId);
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    await db.delete(familyJoinRequests).where(mine); // they joined another family meanwhile
    throw new AppError("ALREADY_IN_FAMILY", 409, "They already joined a family");
  }
  await syncFamilyRewards(familyId);
}

// The owner can't leave; they disband instead.
// Family chat: members only. `after` returns just the newer messages (the app polls with the last id it has).
export async function messages(viewerId: string, familyId: string, after?: number) {
  if (!(await roleIn(familyId, viewerId))) throw new AppError("NOT_IN_FAMILY", 403, "Only family members can see the chat");
  const rows = await db
    .select({ id: familyMessages.id, body: familyMessages.body, imageUrl: familyMessages.imageUrl, audioUrl: familyMessages.audioUrl, audioMs: familyMessages.audioMs, mentions: familyMessages.mentions, mentionAll: familyMessages.mentionAll, createdAt: familyMessages.createdAt, sender: userSummary })
    .from(familyMessages)
    .innerJoin(users, eq(users.id, familyMessages.userId))
    .where(and(eq(familyMessages.familyId, familyId), after ? sql`${familyMessages.id} > ${after}` : undefined))
    .orderBy(desc(familyMessages.id))
    .limit(50);
  return rows.reverse();
}

export async function canPost(user: User, familyId: string) {
  assertCanParticipate(user);
  if (!(await roleIn(familyId, user.id))) throw new AppError("NOT_IN_FAMILY", 403, "Only family members can chat");
  rateLimit(`familyChat:${user.id}`, 20, 60_000);
}

// Saves a message (after canPost) and pushes it to every member's phone ("family:msg": the open chat shows it, a
// backgrounded app notifies). Tagged members (@name, or everyone with @All) get a "mentioned you" notification instead.
export async function postMessage(
  user: User,
  familyId: string,
  m: { body: string; imageUrl?: string; audioUrl?: string; audioMs?: number },
  tag: { mentions: string[]; all: boolean } = { mentions: [], all: false },
) {
  const [[f], members] = await Promise.all([
    db.select({ name: families.name }).from(families).where(eq(families.id, familyId)),
    db.select({ userId: familyMembers.userId, role: familyMembers.role, name: users.displayName }).from(familyMembers).innerJoin(users, eq(users.id, familyMembers.userId)).where(eq(familyMembers.familyId, familyId)),
  ]);
  const myRole = members.find((x) => x.userId === user.id)?.role;
  if (tag.all && myRole === "MEMBER") throw new AppError("NOT_FAMILY_ADMIN", 403, "Only the owner, co-owners and admins can mention everyone");
  const mentionAll = tag.all && m.body.includes("@All");
  // Only real members whose @name is in the text count; never the sender.
  const mentions = members.filter((x) => tag.mentions.includes(x.userId) && x.userId !== user.id && x.name && m.body.includes(`@${x.name}`)).map((x) => x.userId);
  const [row] = await db.insert(familyMessages).values({ familyId, userId: user.id, ...m, mentions, mentionAll }).returning();
  io.to(members.map((x) => userChannel(x.userId))).emit("family:msg", { familyId, familyName: f?.name, id: row!.id, senderId: user.id, senderName: user.displayName, body: row!.body });
  const others = members.map((x) => x.userId).filter((id) => id !== user.id);
  const tagged = new Set(mentionAll ? others : mentions);
  const who = user.displayName ?? "Someone";
  sendPush(others.filter((id) => !tagged.has(id)), { kind: "family", tag: `family:${familyId}`, title: f?.name ?? "Family chat", body: `${who}: ${m.imageUrl ? "📷 Photo" : m.audioUrl ? "🎤 Voice message" : row!.body}` });
  if (tagged.size) sendPush([...tagged], { kind: "family", tag: `family-mention:${familyId}:${row!.id}`, title: `${who} mentioned you in ${f?.name ?? "your family"}`, body: row!.body });
  return { id: row!.id };
}

export async function leave(user: User, familyId: string) {
  const [gone] = await db
    .delete(familyMembers)
    .where(and(eq(familyMembers.userId, user.id), eq(familyMembers.familyId, familyId), ne(familyMembers.role, "OWNER")))
    .returning();
  if (gone) return;
  throw (await roleIn(familyId, user.id)) === "OWNER" ? new AppError("OWNER_CANNOT_LEAVE", 409, "Disband the family instead") : new AppError("NOT_IN_FAMILY", 404);
}

export async function disband(user: User, familyId: string) {
  const [gone] = await db.delete(families).where(and(eq(families.id, familyId), eq(families.ownerId, user.id))).returning();
  if (!gone) throw new AppError("NOT_FAMILY_OWNER", 403, "Only the owner can do that");
}

// The owner hands the family to another member (found by their ID in the app): they become the owner, the old owner
// stays on as an admin and can then leave like anyone else.
export async function handover(user: User, familyId: string, toUserId: string) {
  assertCanParticipate(user);
  rateLimit(`familyHandover:${user.id}`, 5, 60_000);
  if ((await roleIn(familyId, user.id)) !== "OWNER") throw new AppError("NOT_FAMILY_OWNER", 403, "Only the owner can do that");
  if (toUserId === user.id) throw new AppError("CANNOT_TARGET_SELF", 400, "You already own this family");
  if ((await roleIn(familyId, toUserId)) === null) throw new AppError("NOT_IN_FAMILY", 404, "They must join your family first");
  const [to] = await db.select({ status: users.status }).from(users).where(eq(users.id, toUserId));
  if (to?.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404, "This account can't take over the family");
  const name = await db.transaction(async (tx) => {
    const [f] = await tx.update(families).set({ ownerId: toUserId }).where(and(eq(families.id, familyId), eq(families.ownerId, user.id))).returning();
    if (!f) throw new AppError("NOT_FAMILY_OWNER", 403, "Only the owner can do that");
    await tx.update(familyMembers).set({ role: "OWNER" }).where(eq(familyMembers.userId, toUserId));
    await tx.update(familyMembers).set({ role: "ADMIN" }).where(eq(familyMembers.userId, user.id));
    return f.name;
  });
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: user.id, recipientId: toUserId, body: `🏠 ${user.displayName ?? "The owner"} handed the family "${name}" over to you. You're the owner now.` })
    .returning();
  pushDm(msg!, user);
  return { ownerId: toUserId };
}

// Owner > co-owner > admin > member. Managers are everyone above member.
const RANK: Record<Role, number> = { OWNER: 3, CO_OWNER: 2, ADMIN: 1, MEMBER: 0 };

export async function assertManager(user: User, familyId: string) {
  const mine = await roleIn(familyId, user.id);
  if (!mine || mine === "MEMBER") throw new AppError("NOT_FAMILY_ADMIN", 403, "Only the owner and admins can do that");
}

// Owner or admin; the route has already stored the upload.
export async function setImage(user: User, familyId: string, imageUrl: string) {
  await assertManager(user, familyId);
  await db.update(families).set({ imageUrl }).where(eq(families.id, familyId));
  return { imageUrl };
}

// The owner names co-owners and admins; a co-owner names admins. Only on someone ranked below you. Each role has its
// own limit from this month's level (people already in a role keep it when the level drops).
export async function setRole(user: User, familyId: string, userId: string, role: "CO_OWNER" | "ADMIN" | "MEMBER") {
  const mine = await roleIn(familyId, user.id);
  if (mine !== "OWNER" && mine !== "CO_OWNER") throw new AppError("NOT_FAMILY_OWNER", 403, "Only the owner and co-owners can do that");
  if (role === "CO_OWNER" && mine !== "OWNER") throw new AppError("NOT_FAMILY_OWNER", 403, "Only the owner can name co-owners");
  const theirs = await roleIn(familyId, userId);
  if (!theirs) throw new AppError("NOT_IN_FAMILY", 404, "They are not in this family");
  if (RANK[theirs] >= RANK[mine]) throw new AppError("CANNOT_TARGET", 403, "You can't change this person's role");
  if (role === "ADMIN" || role === "CO_OWNER") {
    const { maxAdmins, maxCoOwners } = (await familyStanding(familyId)).level;
    const max = role === "ADMIN" ? maxAdmins : maxCoOwners;
    const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(familyMembers).where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.role, role), ne(familyMembers.userId, userId)));
    if ((c?.n ?? 0) >= max) throw new AppError(role === "ADMIN" ? "ADMINS_FULL" : "CO_OWNERS_FULL", 409, `This family can have ${max} ${role === "ADMIN" ? "admins" : "co-owners"} at its level`);
  }
  await db
    .update(familyMembers)
    .set({ role })
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.familyId, familyId), ne(familyMembers.role, "OWNER")));
}

// Managers remove people ranked below them (owner: anyone else; co-owner: admins and members; admin: members).
export async function kick(user: User, familyId: string, userId: string) {
  const mine = await roleIn(familyId, user.id);
  if (!mine || mine === "MEMBER") throw new AppError("NOT_FAMILY_ADMIN", 403, "Only the owner and admins can do that");
  const theirs = await roleIn(familyId, userId);
  if (!theirs || RANK[theirs] >= RANK[mine]) throw new AppError("CANNOT_REMOVE", 403, "You can't remove this person");
  const [gone] = await db
    .delete(familyMembers)
    .where(and(eq(familyMembers.userId, userId), eq(familyMembers.familyId, familyId), eq(familyMembers.role, theirs)))
    .returning();
  if (!gone) throw new AppError("CANNOT_REMOVE", 403, "You can't remove this person");
}

// Owner or admin invites someone they follow, as a DM card. Joining is still the invitee's choice.
export async function invite(user: User, familyId: string, toUserId: string) {
  assertCanParticipate(user);
  rateLimit(`familyInvite:${user.id}`, 30, 60_000);
  const mine = await roleIn(familyId, user.id);
  if (!mine || mine === "MEMBER") throw new AppError("NOT_FAMILY_ADMIN", 403, "Only the owner and admins can invite");
  const [follow] = await db
    .select({ id: follows.followedId })
    .from(follows)
    .where(and(eq(follows.followerId, user.id), eq(follows.followedId, toUserId)));
  if (!follow) throw new AppError("NOT_FOLLOWING", 403, "You can only invite people you follow");
  const [blocked] = await db
    .select({ a: blocks.blockerId })
    .from(blocks)
    .where(or(and(eq(blocks.blockerId, user.id), eq(blocks.blockedId, toUserId)), and(eq(blocks.blockerId, toUserId), eq(blocks.blockedId, user.id))));
  if (blocked) throw new AppError("BLOCKED", 403, "You can't invite this person");
  const [theirs] = await db.select({ familyId: familyMembers.familyId }).from(familyMembers).where(eq(familyMembers.userId, toUserId));
  if (theirs) throw new AppError("ALREADY_IN_FAMILY", 409, theirs.familyId === familyId ? "They are already in your family" : "They are already in a family");
  const [f] = await db.select({ name: families.name }).from(families).where(eq(families.id, familyId));
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: user.id, recipientId: toUserId, body: `🏠 Join my family "${f!.name}"`, familyId })
    .returning();
  pushDm(msg!, user);
  return { invited: true };
}
