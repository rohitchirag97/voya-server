import { and, asc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db, isUniqueViolation } from "../db";
import { agencies, agencyHosts, directMessages, giftTransactions, recharges, users, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { grantBadge, revokeBadge } from "./badges";
import { AGENCY_SHARE } from "../lib/salaryLevels";
import { pushDm } from "./dmPush";
import { hostDiamondHistory, hostDiamonds, micToday, monthForAgency, monthForHost } from "./hostMonth";
import { userSummary } from "./rooms";
import { passAgencyPlace, syncAgencyLook } from "./team";

// A host who asked to leave goes when the owner approves, or by themselves once their account has been quiet this long:
// no app use, no gifts sent or received, no recharges.
export const INACTIVE_MONTHS = 3;
const BADGE = "agency_owner";

type Agency = typeof agencies.$inferSelect;
const publicAgency = (a: Agency) => ({ agencyId: a.id, code: a.code, name: a.name, imageUrl: a.imageUrl, status: a.status, kind: a.kind });
const busy = () => new AppError("ALREADY_IN_AGENCY", 409, "Already in an agency or has a pending request");

// Release LEAVING hosts who have been inactive for INACTIVE_MONTHS. Run before anything reads memberships.
export function expireLeaves() {
  const cutoff = sql`now() - ${`${INACTIVE_MONTHS} months`}::interval`;
  return db.delete(agencyHosts).where(
    and(
      eq(agencyHosts.status, "LEAVING"),
      lt(agencyHosts.leaveRequestedAt, cutoff),
      sql`not exists (select 1 from ${users} u where u.id = ${agencyHosts.userId} and u.last_seen_at >= ${cutoff})`,
      sql`not exists (select 1 from ${giftTransactions} g where g.sender_id = ${agencyHosts.userId} and g.created_at >= ${cutoff})`,
      sql`not exists (select 1 from ${giftTransactions} g where g.recipient_id = ${agencyHosts.userId} and g.created_at >= ${cutoff})`,
      sql`not exists (select 1 from ${recharges} r where r.user_id = ${agencyHosts.userId} and r.created_at >= ${cutoff})`,
    ),
  );
}

const openAgencyOf = async (ownerId: string) =>
  (await db.select().from(agencies).where(and(eq(agencies.ownerId, ownerId), ne(agencies.status, "CLOSED"))))[0];

async function ownedActive(owner: User) {
  const a = await openAgencyOf(owner.id);
  if (!a) throw new AppError("NOT_AGENCY_OWNER", 403, "You don't run an agency");
  if (a.status !== "ACTIVE") throw new AppError("AGENCY_SUSPENDED", 409, "Your agency is suspended. Contact VoyaLive support.");
  return a;
}

// ---------- staff ----------

// Whether this person could be given an agency now (the panel checks before sending the offer).
export async function assertCanOwn(owner: User) {
  if (owner.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404);
  const [host] = await db.select({ status: agencyHosts.status }).from(agencyHosts).where(eq(agencyHosts.userId, owner.id));
  if (host?.status === "ACTIVE" || host?.status === "LEAVING") throw new AppError("OWNER_IS_HOST", 409, "They're a host in an agency. They must leave it first.");
  if (await openAgencyOf(owner.id)) throw new AppError("ALREADY_OWNER", 409, "They already run an agency");
  return host;
}

export async function createAgency(owner: User, name: string, kind: Agency["kind"]) {
  const host = await assertCanOwn(owner);
  try {
    const a = await db.transaction(async (tx) => {
      if (host) await tx.delete(agencyHosts).where(eq(agencyHosts.userId, owner.id)); // a pending application or invite lapses
      return (await tx.insert(agencies).values({ name, kind, ownerId: owner.id }).returning())[0]!;
    });
    await grantBadge(owner.id, BADGE, null);
    await syncAgencyLook(owner.id);
    return publicAgency(a);
  } catch (e) {
    throw isUniqueViolation(e) ? new AppError("ALREADY_OWNER", 409, "They already run an agency") : e;
  }
}

export async function listAgencies() {
  await expireLeaves();
  // The owner is a host of their own agency too (services/diamonds.ts), so an open agency counts them.
  const hosts = sql<number>`((select count(*)::int from ${agencyHosts} h where h.agency_id = ${agencies.id} and h.status in ('ACTIVE', 'LEAVING'))
    + (case when ${agencies.status} <> 'CLOSED' then 1 else 0 end))`;
  return db
    .select({
      agencyId: agencies.id, code: agencies.code, name: agencies.name, imageUrl: agencies.imageUrl, status: agencies.status, kind: agencies.kind, createdAt: agencies.createdAt, hosts,
      owner: { ...userSummary, publicId: users.publicId },
      // Who it's under in the business team: null = not in the team; leader null = directly under VoyaLive.
      team: sql<{ leader: { displayName: string | null; publicId: number; role: string } | null } | null>`(select json_build_object('leader',
        (select json_build_object('displayName', l.display_name, 'publicId', l.public_id, 'role', lm.role) from ${users} l join team_members lm on lm.user_id = l.id where l.id = m.parent_id))
        from team_members m where m.user_id = ${agencies.ownerId})`,
    })
    .from(agencies)
    .innerJoin(users, eq(users.id, agencies.ownerId))
    .orderBy(asc(agencies.status), asc(agencies.code));
}

// Rename, suspend, reactivate or close. The badge shows only while the agency is active; closing lets every host go.
export async function updateAgency(agencyId: string, patch: { name?: string; status?: Agency["status"]; kind?: Agency["kind"] }) {
  const [cur] = await db.select().from(agencies).where(eq(agencies.id, agencyId));
  if (!cur) throw new AppError("AGENCY_NOT_FOUND", 404);
  if (cur.status === "CLOSED") throw new AppError("AGENCY_CLOSED", 409, "This agency is closed");
  const a = await db.transaction(async (tx) => {
    if (patch.status === "CLOSED") await tx.delete(agencyHosts).where(eq(agencyHosts.agencyId, agencyId));
    return (await tx.update(agencies).set(patch).where(eq(agencies.id, agencyId)).returning())[0]!;
  });
  if (a.status === "ACTIVE") await grantBadge(a.ownerId, BADGE, null);
  else await revokeBadge(a.ownerId, BADGE);
  if (a.status === "CLOSED") await syncAgencyLook(a.ownerId);
  return publicAgency(a);
}

export async function setAgencyImage(agencyId: string, imageUrl: string) {
  const [a] = await db.update(agencies).set({ imageUrl }).where(and(eq(agencies.id, agencyId), ne(agencies.status, "CLOSED"))).returning();
  if (!a) throw new AppError("AGENCY_NOT_FOUND", 404);
  return publicAgency(a);
}

// ---------- hosts ----------

// What the app shows on the Agency screen: the agency I run, and/or my place in one.
export async function myAgency(userId: string) {
  await expireLeaves();
  const owned = await openAgencyOf(userId);
  const [m] = await db.select().from(agencyHosts).innerJoin(agencies, eq(agencies.id, agencyHosts.agencyId)).where(eq(agencyHosts.userId, userId));
  return {
    owned: owned ? publicAgency(owned) : null,
    membership: m
      ? { ...publicAgency(m.agencies), hostStatus: m.agency_hosts.status, requestedAt: m.agency_hosts.requestedAt, joinedAt: m.agency_hosts.joinedAt, leaveRequestedAt: m.agency_hosts.leaveRequestedAt }
      : null,
    // My diamonds, mic time and level this month: as a host, or as the owner (a host of their own agency too).
    month: owned ? await monthForHost(userId, owned.id) : m?.agency_hosts.joinedAt ? await monthForHost(userId, m.agencies.id) : null,
    ...(await db.select({ salaryInCoins: users.salaryInCoins, publicId: users.publicId }).from(users).where(eq(users.id, userId)))[0], // publicId: for the Data center card
    inactiveMonths: INACTIVE_MONTHS,
  };
}

// My salary diamonds and conversions this month, for the same agency as `month` above.
async function hostingSince(userId: string) {
  const owned = await openAgencyOf(userId);
  if (owned) return { agencyId: owned.id, since: owned.createdAt };
  const [m] = await db.select().from(agencyHosts).where(eq(agencyHosts.userId, userId));
  if (!m?.joinedAt) throw new AppError("NOT_A_HOST", 403, "Join an agency first");
  return { agencyId: m.agencyId, since: m.joinedAt };
}
export async function myDiamonds(userId: string) {
  const { agencyId, since } = await hostingSince(userId);
  return hostDiamonds(userId, agencyId, since);
}
export async function myDiamondHistory(userId: string, kind: "received" | "converted", cursor?: number) {
  return hostDiamondHistory(userId, (await hostingSince(userId)).since, kind, cursor);
}

// How a host takes their monthly salary: cash (default) or coins with the bonus. Read when the month is paid.
export async function setSalaryInCoins(user: User, inCoins: boolean) {
  await db.update(users).set({ salaryInCoins: inCoins }).where(eq(users.id, user.id));
  return myAgency(user.id);
}

// Look an agency up by the code people share, to apply.
export async function byCode(code: number) {
  const [row] = await db
    .select({ agency: agencies, owner: { ...userSummary, publicId: users.publicId } })
    .from(agencies)
    .innerJoin(users, eq(users.id, agencies.ownerId))
    .where(and(eq(agencies.code, code), eq(agencies.status, "ACTIVE")));
  if (!row) throw new AppError("AGENCY_NOT_FOUND", 404, "No agency with that ID");
  return { ...publicAgency(row.agency), owner: row.owner };
}

async function assertNotOwner(userId: string) {
  const a = await openAgencyOf(userId);
  // A suspended agency is still theirs (suspension is temporary): only closing it frees them to join another.
  if (a) throw new AppError("IS_AGENCY_OWNER", 409, a.status === "ACTIVE" ? "Agency owners can't be hosts" : `You still own ${a.name} (suspended). Ask support to close it before joining another agency.`);
}

export async function apply(user: User, agencyId: string) {
  assertCanParticipate(user);
  rateLimit(`agencyApply:${user.id}`, 10, 60_000);
  const [a] = await db.select().from(agencies).where(eq(agencies.id, agencyId));
  if (a?.status !== "ACTIVE") throw new AppError("AGENCY_NOT_FOUND", 404, "No agency with that ID");
  await assertNotOwner(user.id);
  try {
    await db.insert(agencyHosts).values({ userId: user.id, agencyId, status: "APPLIED" });
  } catch (e) {
    throw isUniqueViolation(e) ? busy() : e;
  }
  return myAgency(user.id);
}

// Withdraw my application, or decline an invite.
export async function cancelRequest(user: User) {
  const [gone] = await db.delete(agencyHosts).where(and(eq(agencyHosts.userId, user.id), inArray(agencyHosts.status, ["APPLIED", "INVITED"]))).returning();
  if (!gone) throw new AppError("NO_REQUEST", 404, "No open application or invite");
  return myAgency(user.id);
}

export async function acceptInvite(user: User) {
  assertCanParticipate(user);
  const [row] = await db
    .update(agencyHosts)
    .set({ status: "ACTIVE", joinedAt: new Date() })
    .where(and(eq(agencyHosts.userId, user.id), eq(agencyHosts.status, "INVITED"), sql`exists (select 1 from ${agencies} a where a.id = ${agencyHosts.agencyId} and a.status = 'ACTIVE')`))
    .returning();
  if (!row) throw new AppError("NO_INVITE", 404, "No invite to accept, or the agency is suspended");
  return myAgency(user.id);
}

export async function requestLeave(user: User) {
  const [row] = await db
    .update(agencyHosts)
    .set({ status: "LEAVING", leaveRequestedAt: new Date() })
    .where(and(eq(agencyHosts.userId, user.id), eq(agencyHosts.status, "ACTIVE")))
    .returning();
  if (!row) throw new AppError("NOT_A_HOST", 404, "You're not a host in an agency");
  return myAgency(user.id);
}

// ---------- owner ----------

// My agency with everyone in or waiting to get in.
export async function ownerView(owner: User) {
  await expireLeaves();
  const a = await openAgencyOf(owner.id);
  if (!a) throw new AppError("NOT_AGENCY_OWNER", 403, "You don't run an agency");
  const rows = await db
    .select({ ...userSummary, publicId: users.publicId, hostStatus: agencyHosts.status, requestedAt: agencyHosts.requestedAt, joinedAt: agencyHosts.joinedAt, leaveRequestedAt: agencyHosts.leaveRequestedAt })
    .from(agencyHosts)
    .innerJoin(users, eq(users.id, agencyHosts.userId))
    .where(eq(agencyHosts.agencyId, a.id))
    .orderBy(asc(agencyHosts.requestedAt));
  // Hosts carry this month's figures; best month first. Totals are what the owner can expect so far.
  const [month, today] = await Promise.all([monthForAgency(a.id), a.kind === "AUDIO" ? micToday(a.id) : null]);
  // The owner first, as a host of their own agency (hostStatus OWNER; older apps don't list it).
  const [me] = await db.select({ ...userSummary, publicId: users.publicId }).from(users).where(eq(users.id, owner.id));
  rows.unshift({ ...me!, hostStatus: "OWNER" as never, requestedAt: a.createdAt, joinedAt: a.createdAt, leaveRequestedAt: null });
  // today: audio hosts only, and only once they've joined.
  const people = rows.map((r) => ({ ...r, month: month.get(r.userId) ?? null, today: today && r.joinedAt ? today(r.userId) : null })).sort((x, y) => (y.month?.diamonds ?? -1) - (x.month?.diamonds ?? -1));
  const hosts = [...month.values()];
  const totals = {
    diamonds: hosts.reduce((s, h) => s + h.diamonds, 0),
    salaries: hosts.reduce((s, h) => s + h.salary, 0),
    agencyBonus: Math.round(hosts.reduce((s, h) => s + h.salary, 0) * AGENCY_SHARE * 100) / 100,
  };
  return { agency: publicAgency(a), people, totals, inactiveMonths: INACTIVE_MONTHS };
}

export async function invite(owner: User, target: User) {
  assertCanParticipate(owner);
  rateLimit(`agencyInvite:${owner.id}`, 30, 60_000);
  const a = await ownedActive(owner);
  if (target.id === owner.id) throw new AppError("CANNOT_TARGET_SELF", 400, "You can't invite yourself");
  if (target.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404);
  await assertNotOwner(target.id);
  try {
    await db.insert(agencyHosts).values({ userId: target.id, agencyId: a.id, status: "INVITED" });
  } catch (e) {
    throw isUniqueViolation(e) ? busy() : e;
  }
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: owner.id, recipientId: target.id, body: `🏢 ${owner.displayName ?? "An agency owner"} invited you to host for "${a.name}" (${a.kind === "LIVE" ? "Live" : "Audio"} agency)`, agencyId: a.id })
    .returning();
  pushDm(msg!, owner);
  return ownerView(owner);
}

// Approve an application (they join), or a leave request (they go now).
export async function approve(owner: User, userId: string) {
  const a = await ownedActive(owner);
  const [row] = await db.select().from(agencyHosts).where(and(eq(agencyHosts.userId, userId), eq(agencyHosts.agencyId, a.id)));
  if (row?.status === "APPLIED") await db.update(agencyHosts).set({ status: "ACTIVE", joinedAt: new Date() }).where(eq(agencyHosts.userId, userId));
  else if (row?.status === "LEAVING") await db.delete(agencyHosts).where(eq(agencyHosts.userId, userId));
  else throw new AppError("NO_REQUEST", 404, "Nothing to approve for this person");
  return ownerView(owner);
}

// Staff only (the panel): move an agency to a new owner, who runs it from now on, this month's totals included. They
// can't already run an agency or host in another one; their own pending request lapses, and a host of this agency
// stops being a host. The old owner is out of the agency. Owners can't hand agencies over themselves.
export async function transferAgency(by: User, agencyId: string, toUserId: string) {
  const [a] = await db.select().from(agencies).where(eq(agencies.id, agencyId));
  if (!a || a.status === "CLOSED") throw new AppError("AGENCY_NOT_FOUND", 404, "No open agency with that ID");
  if (toUserId === a.ownerId) throw new AppError("CANNOT_TARGET_SELF", 400, "They already run this agency");
  const [to] = await db.select({ status: users.status }).from(users).where(eq(users.id, toUserId));
  if (to?.status !== "ACTIVE") throw new AppError("USER_NOT_FOUND", 404, "This account can't take over the agency");
  await assertNotOwner(toUserId).catch(() => {
    throw new AppError("ALREADY_OWNER", 409, "They already run an agency");
  });
  const [host] = await db.select().from(agencyHosts).where(eq(agencyHosts.userId, toUserId));
  if (host && host.agencyId !== a.id && (host.status === "ACTIVE" || host.status === "LEAVING")) throw new AppError("OWNER_IS_HOST", 409, "They host for another agency. They must leave it first.");
  try {
    await db.transaction(async (tx) => {
      if (host) await tx.delete(agencyHosts).where(eq(agencyHosts.userId, toUserId));
      await tx.update(agencies).set({ ownerId: toUserId }).where(eq(agencies.id, a.id));
    });
  } catch (e) {
    throw isUniqueViolation(e) ? new AppError("ALREADY_OWNER", 409, "They already run an agency") : e;
  }
  await revokeBadge(a.ownerId, BADGE);
  await passAgencyPlace(a.ownerId, toUserId, a.name);
  if (a.status === "ACTIVE") await grantBadge(toUserId, BADGE, null);
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: by.id, recipientId: toUserId, body: `🏢 VoyaLive moved the ${a.kind === "LIVE" ? "Live" : "Audio"} agency "${a.name}" (ID ${a.code}) to you. You run it now.` })
    .returning();
  pushDm(msg!, by);
  return { ownerId: toUserId };
}

// Turn down an application, take back an invite, or remove a host.
export async function removePerson(owner: User, userId: string) {
  const a = await openAgencyOf(owner.id);
  if (!a) throw new AppError("NOT_AGENCY_OWNER", 403, "You don't run an agency");
  const [gone] = await db.delete(agencyHosts).where(and(eq(agencyHosts.userId, userId), eq(agencyHosts.agencyId, a.id))).returning();
  if (!gone) throw new AppError("NOT_IN_AGENCY", 404, "They're not in your agency");
  return ownerView(owner);
}
