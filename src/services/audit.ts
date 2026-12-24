import { and, desc, eq, gte, lt, lte, type SQL } from "drizzle-orm";
import type { Context, Next } from "hono";
import { db } from "../db";
import { auditLog, staffRoles, teamMembers, users } from "../db/schema";
import type { Env } from "../http";
import { userSummary } from "./rooms";

// Audit log: every change (POST/PUT/PATCH/DELETE that worked) made through the API by someone with a staff role or an
// approved business-team role, from the panel or the app. Not recorded: private DMs (dm routes), sign-in, and reads.
// Coin movements have their own log (coin audit). shortcut: kept forever; add a clean-up job if the table grows too big.

const SKIP = /^\/v1\/(dm\/|dm$|auth\/|me\/push|me\/presence)/;
const SECRET = /pass|otp|token|secret|idempotency|refresh/i;
const MAX_BODY = 4000;

// Who counts, and the role to show: cached for a minute so ordinary users cost one lookup a minute at most.
const roles = new Map<string, { role: string | null; at: number }>();
async function roleOf(user: { id: string; staffRole: string | null }) {
  const key = `${user.id}:${user.staffRole}`; // a staff change shows at once; a new team role within a minute
  const hit = roles.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.role;
  let role: string | null = null;
  if (user.staffRole) role = (await db.select({ name: staffRoles.name }).from(staffRoles).where(eq(staffRoles.id, user.staffRole)))[0]?.name ?? user.staffRole;
  else {
    const [m] = await db.select({ role: teamMembers.role, status: teamMembers.status }).from(teamMembers).where(eq(teamMembers.userId, user.id));
    if (m?.status === "APPROVED") role = m.role;
  }
  if (roles.size > 50_000) roles.clear();
  roles.set(key, { role, at: Date.now() });
  return role;
}

// Blank anything that looks like a secret, at any depth.
export function scrub(v: unknown, depth = 0): unknown {
  if (depth > 5 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => scrub(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET.test(k) ? "•••" : scrub(x, depth + 1)]));
}

export async function auditMiddleware(c: Context<Env>, next: Next) {
  const write = c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS" && !SKIP.test(c.req.path);
  // Read the body before the route does (a copy, so the route still gets it).
  const raw = write && c.req.header("content-type")?.includes("application/json") ? await c.req.raw.clone().text().catch(() => "") : null;
  await next();
  const user = c.get("user");
  if (!write || !user || c.res.status >= 400) return;
  const role = await roleOf(user).catch(() => null);
  if (!role) return;
  let body: unknown = null;
  if (raw) {
    try {
      body = scrub(JSON.parse(raw));
    } catch {
      body = null;
    }
    if (body && JSON.stringify(body).length > MAX_BODY) body = { cut: JSON.stringify(body).slice(0, MAX_BODY) };
  } else if (write && c.req.header("content-type")?.includes("multipart")) body = { upload: true };
  const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  db.insert(auditLog)
    .values({ actorId: user.id, role, method: c.req.method, path: c.req.path.replace(/^\/v1/, ""), body, status: c.res.status, ip })
    .catch((e) => console.error(JSON.stringify({ level: "error", msg: "audit write failed", error: String(e) })));
}

// The panel's list, newest first, 100 at a time (before: the id to continue from).
export async function list(f: { actorId?: string; role?: string; from?: Date; to?: Date; before?: number }) {
  const where: SQL[] = [];
  if (f.actorId) where.push(eq(auditLog.actorId, f.actorId));
  if (f.role) where.push(eq(auditLog.role, f.role));
  if (f.from) where.push(gte(auditLog.createdAt, f.from));
  if (f.to) where.push(lte(auditLog.createdAt, f.to));
  if (f.before) where.push(lt(auditLog.id, f.before));
  const rows = await db
    .select({ id: auditLog.id, role: auditLog.role, method: auditLog.method, path: auditLog.path, body: auditLog.body, status: auditLog.status, ip: auditLog.ip, createdAt: auditLog.createdAt, actor: { ...userSummary, publicId: users.publicId } })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.actorId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(auditLog.id))
    .limit(101);
  const roleNames = await db.selectDistinct({ role: auditLog.role }).from(auditLog);
  return { entries: rows.slice(0, 100), next: rows.length > 100 ? rows[99]!.id : null, roles: roleNames.map((r) => r.role).sort() };
}
