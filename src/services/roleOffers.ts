import { eq } from "drizzle-orm";
import { db } from "../db";
import { directMessages, roleOffers, users, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { createAgency } from "./agencies";
import { pushDm } from "./dmPush";
import { userSummary } from "./rooms";
import { createSub } from "./sellers";
import { addNow, ROLE_NAMES, type TeamRole } from "./team";

// Nobody gets a role without saying yes: the team tree, the panel's Create agency and a seller naming a sub seller all
// send an offer here; the person accepts or rejects it in the app (the DM card). Each source's own checks run when the
// offer is made (so mistakes show at once) and again when it's accepted (things may have changed since).

type Offer = typeof roleOffers.$inferInsert;
const NAME = (o: Pick<Offer, "kind" | "role">) => (o.kind === "TEAM" ? ROLE_NAMES[o.role as TeamRole] : o.kind === "AGENCY" ? "Agency owner" : "Sub seller");

export async function offer(by: User, target: User, o: Omit<Offer, "userId" | "offeredBy" | "createdAt">) {
  rateLimit(`roleOffer:${by.id}`, 30, 60_000);
  const row = { ...o, userId: target.id, offeredBy: by.id, createdAt: new Date() };
  await db.insert(roleOffers).values(row).onConflictDoUpdate({ target: roleOffers.userId, set: row }); // a new offer replaces an older one
  const what = o.kind === "AGENCY" || o.role === "AGENCY" ? ` for the ${o.agencyKind === "LIVE" ? "Live" : "Audio"} agency "${o.agencyName}"` : "";
  const [msg] = await db
    .insert(directMessages)
    .values({ senderId: by.id, recipientId: target.id, body: `🤝 ${by.displayName ?? "Someone"} offered you the ${NAME(o)} role${what}. Accept it to start.`, payload: { roleOffer: true } })
    .returning();
  pushDm(msg!, by);
  return { userId: target.id, role: o.role ?? NAME(o), status: "OFFERED" as const };
}

export async function mine(user: User) {
  const [o] = await db.select().from(roleOffers).where(eq(roleOffers.userId, user.id));
  if (!o) return { offer: null };
  const [from] = await db.select(userSummary).from(users).where(eq(users.id, o.offeredBy));
  return { offer: { kind: o.kind, role: o.role, roleName: NAME(o), agencyName: o.agencyName, agencyKind: o.agencyKind, from: from ?? null, createdAt: o.createdAt } };
}

const take = async (userId: string) => {
  const [o] = await db.delete(roleOffers).where(eq(roleOffers.userId, userId)).returning();
  if (!o) throw new AppError("NO_OFFER", 404, "This offer is no longer open");
  return o;
};

// The role starts as if the offerer had given it now (a coin seller from a non-owner still waits for approval).
export async function accept(user: User) {
  const o = await take(user.id); // taken first, so a double tap can't start it twice
  try {
    const [by] = await db.select().from(users).where(eq(users.id, o.offeredBy));
    if (o.kind === "AGENCY") return await createAgency(user, o.agencyName!, o.agencyKind!);
    if (o.kind === "SUB_SELLER") return await createSub(by!, user);
    return await addNow(by!, user, o.role as TeamRole, o.agencyName ?? undefined, o.agencyKind ?? undefined);
  } catch (e) {
    await db.insert(roleOffers).values(o).onConflictDoNothing(); // it couldn't start: the offer stays open
    throw e;
  }
}

export async function reject(user: User) {
  const o = await take(user.id);
  const [msg] = await db.insert(directMessages).values({ senderId: user.id, recipientId: o.offeredBy, body: `🙅 I declined the ${NAME(o)} role.` }).returning();
  pushDm(msg!, user);
  return { rejected: true };
}
