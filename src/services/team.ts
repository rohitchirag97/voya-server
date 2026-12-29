import { aliasedTable, and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, isUniqueViolation } from "../db";
import { agencies, agencyHosts, directMessages, teamLooks, teamMembers, userBadges, userCosmetics, users, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { OWNER_ROLE } from "../lib/permissions";
import { rateLimit } from "../lib/rateLimit";
import { createAgency } from "./agencies";

type AgencyKind = "AUDIO" | "LIVE";
import { grantBadge } from "./badges";
import { pushDm } from "./dmPush";
import { userSummary } from "./rooms";
import { can } from "./roles";
import { decideCoinSeller } from "./sellers";
import { offer } from "./roleOffers";

// The business team (schema teamMembers): who may add whom, the approval queue, and each role's badge and frame.
// shortcut: no commission yet; the tree (parentId) is what it will be worked out from once the rates are decided.

export const TEAM_ROLES = ["SUPER_ADMIN", "ADMIN", "BD", "AGENCY", "COIN_SELLER"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];
export const ROLE_NAMES: Record<TeamRole, string> = { SUPER_ADMIN: "Super Admin", ADMIN: "Admin", BD: "BD", AGENCY: "Agency", COIN_SELLER: "Coin seller" };
const CAN_ADD: Record<TeamRole | typeof OWNER_ROLE, TeamRole[]> = {
  OWNER: ["SUPER_ADMIN", "ADMIN", "BD", "AGENCY", "COIN_SELLER"],
  SUPER_ADMIN: ["ADMIN", "BD", "AGENCY", "COIN_SELLER"],
  ADMIN: ["BD", "AGENCY", "COIN_SELLER"],
  BD: ["AGENCY", "COIN_SELLER"],
  AGENCY: [],
  COIN_SELLER: [],
};

const isOwner = (u: Pick<User, "staffRole">) => u.staffRole === OWNER_ROLE;
const memberOf = async (userId: string) => (await db.select().from(teamMembers).where(eq(teamMembers.userId, userId)))[0];

// What this person may add: the owner anything, an approved member by their role, anyone else nothing.
async function addable(actor: User): Promise<TeamRole[]> {
  if (isOwner(actor)) return CAN_ADD.OWNER;
  const m = await memberOf(actor.id);
  return m?.status === "APPROVED" ? CAN_ADD[m.role] : [];
}

const adder = aliasedTable(users, "adder");
const memberCols = { ...userSummary, publicId: users.publicId, role: teamMembers.role, status: teamMembers.status, agencyName: teamMembers.agencyName, createdAt: teamMembers.createdAt };

export const teamRoleOf = async (userId: string) => {
  const m = await memberOf(userId);
  return m?.status === "APPROVED" ? m.role : null;
};

// My place in the team, what I may add, and the people directly under me (pending ones too).
export async function myTeam(user: User) {
  const me = await memberOf(user.id);
  const members = await db.select(memberCols).from(teamMembers).innerJoin(users, eq(users.id, teamMembers.userId)).where(eq(teamMembers.parentId, user.id)).orderBy(asc(teamMembers.createdAt));
  return {
    me: me ? { role: me.role, status: me.status } : null,
    canAdd: await addable(user),
    approver: await can(user, "team.approve"),
    members,
  };
}

// Add someone under me: they're sent an offer (services/roleOffers.ts) and nothing starts until they accept it, which
// runs addNow. My own agency needs no offer. The checks below run at offer time too, so a mistake shows at once.
export async function add(actor: User, target: User, role: TeamRole, agencyName?: string, agencyKind?: AgencyKind) {
  rateLimit(`teamAdd:${actor.id}`, 20, 60_000);
  if (target.id === actor.id) return addNow(actor, target, role, agencyName, agencyKind);
  await check(actor, target, role, agencyName, agencyKind);
  const m = await memberOf(target.id);
  if (m && !isOwner(actor) && m.parentId !== actor.id)
    throw new AppError("ALREADY_IN_TEAM", 409, "They're already in someone else's team. Only the person above them or the owner can change their role.");
  if (m?.role === role && m.status === "APPROVED" && (role !== "AGENCY" || (await runsAgency(target.id)))) return { userId: target.id, role, status: "APPROVED" as const };
  return offer(actor, target, { kind: "TEAM", role, agencyName: role === "AGENCY" ? agencyName!.trim() : null, agencyKind: role === "AGENCY" ? agencyKind! : null });
}

// Only a coin seller waits for approval (unless I'm the owner); every other role starts at once.
// agencyKind (AUDIO | LIVE): which salary sheet the new agency's hosts are paid on; asked when adding an Agency.
export async function addNow(actor: User, target: User, role: TeamRole, agencyName?: string, agencyKind?: AgencyKind) {
  await check(actor, target, role, agencyName, agencyKind);
  // Their own agency: they're already an approved member (or the owner), so it opens now; their team role stays as is.
  if (target.id === actor.id) {
    await createAgency(actor, agencyName!.trim(), agencyKind!);
    return { userId: actor.id, role, status: "APPROVED" as const };
  }
  try {
    await db.insert(teamMembers).values({ userId: target.id, role, parentId: isOwner(actor) ? null : actor.id, agencyName: role === "AGENCY" ? agencyName!.trim() : null, addedBy: actor.id });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // The owner changes anyone's role; a member only the people directly under them (to a role they may add).
    if (!isOwner(actor) && (await memberOf(target.id))?.parentId !== actor.id)
      throw new AppError("ALREADY_IN_TEAM", 409, "They're already in someone else's team. Only the person above them or the owner can change their role.");
    return changeRole(actor, target, role, agencyName, agencyKind);
  }
  if (isOwner(actor) || role !== "COIN_SELLER") return settle(actor, target.id, agencyKind);
  return { userId: target.id, role, status: "PENDING" as const };
}

// Who may add whom and what an add needs; run when the offer is made and again when it's accepted.
async function check(actor: User, target: User, role: TeamRole, agencyName?: string, agencyKind?: AgencyKind) {
  if (!(await addable(actor)).includes(role)) throw new AppError("TEAM_CANNOT_ADD", 403, `You can't add a ${ROLE_NAMES[role]}`);
  if (target.id === actor.id && role !== "AGENCY") throw new AppError("CANNOT_TARGET_SELF", 400, "You can't add yourself");
  if (target.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404);
  if (role === "AGENCY" && !agencyName?.trim()) throw new AppError("AGENCY_NAME_REQUIRED", 400, "Give the agency a name");
  if (role === "AGENCY" && !agencyKind) throw new AppError("AGENCY_KIND_REQUIRED", 400, "Choose the agency type: Audio or Live");
  if (role === "AGENCY" && target.id !== actor.id) {
    const [host] = await db.select({ status: agencyHosts.status }).from(agencyHosts).where(eq(agencyHosts.userId, target.id));
    if (host?.status === "ACTIVE" || host?.status === "LEAVING") throw new AppError("OWNER_IS_HOST", 409, "They're a host in an agency. They must leave it first.");
    // One agency per person: a newcomer who already runs one is refused before joining, so nothing is left half done.
    // (A team member moved to Agency keeps the agency they have: changeRole.)
    const [owned] = await db.select({ id: agencies.id }).from(agencies).where(and(eq(agencies.ownerId, target.id), ne(agencies.status, "CLOSED")));
    if (owned && !(await memberOf(target.id))) throw new AppError("ALREADY_OWNER", 409, "They already run an agency. One person can have only one agency.");
  }
}

// The approval queue (staff with team.approve): every waiting add, oldest first, with who added them.
export async function pending() {
  return db
    .select({ ...memberCols, addedBy: { userId: adder.id, displayName: adder.displayName, publicId: adder.publicId } })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .innerJoin(adder, eq(adder.id, teamMembers.addedBy))
    .where(eq(teamMembers.status, "PENDING"))
    .orderBy(asc(teamMembers.createdAt));
}

// Approve: an Agency opens, a Coin seller becomes a top seller, and the role's badge and frame are given. Nobody
// approves their own add (the owner's adds approve themselves in add).
export async function approve(actor: User, userId: string) {
  const m = await memberOf(userId);
  if (!m || m.status !== "PENDING") throw new AppError("NOTHING_TO_APPROVE", 404, "Nothing waiting for this person");
  if (m.addedBy === actor.id && !isOwner(actor)) throw new AppError("CANNOT_APPROVE_OWN", 403, "Someone else must approve your add");
  return settle(actor, userId);
}

// Start the waiting member in their role.
async function settle(actor: User, userId: string, agencyKind?: AgencyKind) {
  const m = (await memberOf(userId))!;
  const [target] = await db.select().from(users).where(eq(users.id, userId));
  if (m.role === "AGENCY") await createAgency(target!, m.agencyName!, agencyKind ?? "AUDIO"); // agencies never wait for approval, so the kind is always passed
  if (m.role === "COIN_SELLER") await decideCoinSeller(userId, true);
  await db.update(teamMembers).set({ status: "APPROVED", decidedBy: actor.id, decidedAt: new Date() }).where(eq(teamMembers.userId, userId));
  await giveLook(userId, m.role);
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: m.addedBy, recipientId: userId, body: `🤝 You're now a ${ROLE_NAMES[m.role]} on the VoyaLive team.` })
    .returning();
  const [from] = await db.select().from(users).where(eq(users.id, m.addedBy));
  pushDm(msg!, from!);
  return { userId, role: m.role, status: "APPROVED" as const };
}

// Move someone already in the team to another role: at once, except a non-owner making them a Coin seller, which waits
// for approval like a new one. Their place in the tree and the people under them stay; the old role's frame and badge
// go, the new role's come. An agency or coin-seller account they already have stays.
async function changeRole(actor: User, target: User, role: TeamRole, agencyName?: string, agencyKind?: AgencyKind) {
  const m = (await memberOf(target.id))!;
  if (m.role === role && m.status === "APPROVED" && (role !== "AGENCY" || (await runsAgency(target.id)))) return { userId: target.id, role, status: "APPROVED" as const };
  if (role === "AGENCY") await createAgency(target, agencyName!.trim(), agencyKind!).catch((e) => { if (!(e instanceof AppError && e.code === "ALREADY_OWNER")) throw e; });
  const wait = role === "COIN_SELLER" && !isOwner(actor);
  if (role === "COIN_SELLER" && !wait) await decideCoinSeller(target.id, true);
  if (m.status === "APPROVED") await dropLook(target.id, m.role, role);
  if (wait) {
    await db.update(teamMembers).set({ role, status: "PENDING", addedBy: actor.id, decidedBy: null, decidedAt: null }).where(eq(teamMembers.userId, target.id));
    return { userId: target.id, role, status: "PENDING" as const };
  }
  await db
    .update(teamMembers)
    .set({ role, status: "APPROVED", agencyName: role === "AGENCY" ? agencyName!.trim() : m.agencyName, decidedBy: actor.id, decidedAt: new Date() })
    .where(eq(teamMembers.userId, target.id));
  await giveLook(target.id, role);
  return { userId: target.id, role, status: "APPROVED" as const };
}

// ---------- staff: the whole team, moving and removing ----------

const parent = aliasedTable(users, "parent");
// Everyone in the team, each with who they're under (null: directly under VoyaLive), top roles first.
export async function everyone() {
  return db
    .select({ ...memberCols, under: { userId: parent.id, displayName: parent.displayName, publicId: parent.publicId } })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .leftJoin(parent, eq(parent.id, teamMembers.parentId))
    .orderBy(asc(teamMembers.role), asc(users.displayName));
}

// Move a member (and everyone under them) under someone else: an approved member whose role may add theirs, or
// nobody (null: directly under VoyaLive). Not under themselves or anyone in their own branch.
// An agency owner who isn't in the team (agency made on the panel's Agencies page) joins it as that agency here, so the
// agency can be put under a BD, Admin or Super Admin and they earn its commission.
export async function move(memberId: string, to: User | null, actor?: User) {
  let m = await memberOf(memberId);
  if (!m) {
    const [own] = await db.select({ name: agencies.name }).from(agencies).where(and(eq(agencies.ownerId, memberId), ne(agencies.status, "CLOSED")));
    if (!own || !actor) throw new AppError("NOT_IN_TEAM", 404, "They're not in the team");
    m = { userId: memberId, role: "AGENCY", status: "APPROVED", parentId: null, agencyName: own.name } as NonNullable<typeof m>;
  }
  if (to) {
    const p = await memberOf(to.id);
    if (!p || p.status !== "APPROVED") throw new AppError("NOT_IN_TEAM", 409, "The new leader must be an approved team member");
    if (!CAN_ADD[p.role].includes(m.role)) throw new AppError("TEAM_CANNOT_ADD", 409, `A ${ROLE_NAMES[p.role]} can't have a ${ROLE_NAMES[m.role]} under them`);
    for (let up: string | null = to.id, i = 0; up && i < 10; i++) {
      if (up === memberId) throw new AppError("TEAM_LOOP", 409, "That person is in their own branch");
      up = (await memberOf(up))?.parentId ?? null;
    }
  }
  await db
    .insert(teamMembers)
    .values({ userId: memberId, role: "AGENCY", status: "APPROVED", parentId: to?.id ?? null, agencyName: m.agencyName, addedBy: actor?.id ?? memberId })
    .onConflictDoUpdate({ target: teamMembers.userId, set: { parentId: to?.id ?? null } });
  return { userId: memberId, under: to?.id ?? null };
}

// Take someone out of the team: the people under them move up to their leader, the role's badge and frame come off.
// An agency or coin-seller account they run stays (close it in Agencies or Coin sellers).
export async function remove(memberId: string) {
  const m = await memberOf(memberId);
  if (!m) throw new AppError("NOT_IN_TEAM", 404, "They're not in the team");
  await db.transaction(async (tx) => {
    await tx.update(teamMembers).set({ parentId: m.parentId }).where(eq(teamMembers.parentId, memberId));
    await tx.delete(teamMembers).where(eq(teamMembers.userId, memberId));
  });
  if (m.status === "APPROVED") await dropLook(memberId, m.role, null);
  return { userId: memberId, removed: true };
}

export async function reject(userId: string) {
  const [gone] = await db.delete(teamMembers).where(and(eq(teamMembers.userId, userId), eq(teamMembers.status, "PENDING"))).returning();
  if (!gone) throw new AppError("NOTHING_TO_APPROVE", 404, "Nothing waiting for this person");
  return { userId, rejected: true };
}

// ---------- looks ----------

const lookTag = (role: TeamRole) => `team:${role}`; // userCosmetics.fromRole: the frame came with this team role

async function giveLook(userId: string, role: TeamRole) {
  const [look] = await db.select().from(teamLooks).where(eq(teamLooks.role, role));
  if (look?.badgeId) await grantBadge(userId, look.badgeId, null);
  if (look?.frameId) {
    await db.insert(userCosmetics).values({ userId, cosmeticId: look.frameId, fromRole: lookTag(role) }).onConflictDoNothing();
    await db.update(users).set({ avatarFrameId: look.frameId }).where(eq(users.id, userId));
  }
}

const runsAgency = async (userId: string) => (await db.$count(agencies, and(eq(agencies.ownerId, userId), ne(agencies.status, "CLOSED")))) > 0;

// The Agency badge and frame are only for someone running an agency: on when it opens, off when it closes. After a close
// they stay in the team tree, because this month's commission on that agency is worked out from it.
export async function syncAgencyLook(userId: string) {
  const m = await memberOf(userId);
  if (m?.role !== "AGENCY" || m.status !== "APPROVED") return;
  if (await runsAgency(userId)) await giveLook(userId, "AGENCY");
  else await dropLook(userId, "AGENCY", null);
}

// An agency moved to a new owner: they take the old owner's place in the team (so the leaders above keep earning on it)
// unless they already have one, and the old owner leaves it.
export async function passAgencyPlace(fromId: string, toId: string, agencyName: string) {
  const m = await memberOf(fromId);
  if (m?.role !== "AGENCY" || m.status !== "APPROVED") return;
  await db.insert(teamMembers).values({ ...m, userId: toId, agencyName, createdAt: new Date() }).onConflictDoNothing();
  await remove(fromId);
  await syncAgencyLook(toId);
}

// The old role's frame comes off (and out of their frames) and its badge goes, unless the new role uses the same one.
async function dropLook(userId: string, from: TeamRole, to: TeamRole | null) {
  const all = await db.select().from(teamLooks).where(inArray(teamLooks.role, to ? [from, to] : [from]));
  const old = all.find((l) => l.role === from);
  const next = all.find((l) => l.role === to);
  const gone = await db.delete(userCosmetics).where(and(eq(userCosmetics.userId, userId), eq(userCosmetics.fromRole, lookTag(from)))).returning({ id: userCosmetics.cosmeticId });
  if (gone.length) await db.update(users).set({ avatarFrameId: null }).where(and(eq(users.id, userId), inArray(users.avatarFrameId, gone.map((g) => g.id))));
  if (old?.badgeId && old.badgeId !== next?.badgeId) await db.delete(userBadges).where(and(eq(userBadges.userId, userId), eq(userBadges.badgeId, old.badgeId)));
}

export const looks = () => db.select().from(teamLooks);

// Set a role's badge and frame; everyone already approved in that role gets them now.
export async function setLook(role: TeamRole, badgeId: string | null, frameId: string | null) {
  await db.insert(teamLooks).values({ role, badgeId, frameId }).onConflictDoUpdate({ target: teamLooks.role, set: { badgeId, frameId } });
  // The role's old frame comes back off everyone who got it with the role (and off their profile if they wore it).
  const old = await db.delete(userCosmetics).where(and(eq(userCosmetics.fromRole, lookTag(role)), frameId ? ne(userCosmetics.cosmeticId, frameId) : undefined)).returning({ userId: userCosmetics.userId, id: userCosmetics.cosmeticId });
  for (const o of old) await db.update(users).set({ avatarFrameId: null }).where(and(eq(users.id, o.userId), eq(users.avatarFrameId, o.id)));
  const ids = (await db.select({ id: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.role, role), eq(teamMembers.status, "APPROVED"),
    role === "AGENCY" ? sql`exists (select 1 from ${agencies} a where a.owner_id = ${teamMembers.userId} and a.status <> 'CLOSED')` : undefined))).map((r) => r.id);
  if (frameId && ids.length) await db.insert(userCosmetics).values(ids.map((userId) => ({ userId, cosmeticId: frameId, fromRole: lookTag(role) }))).onConflictDoNothing();
  if (badgeId) for (const id of ids) await grantBadge(id, badgeId, null);
  if (frameId && ids.length) await db.update(users).set({ avatarFrameId: frameId }).where(inArray(users.id, ids));
  return { role, badgeId, frameId };
}
