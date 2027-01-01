import { and, eq, inArray, sql } from "drizzle-orm";
import { db, isUniqueViolation } from "../db";
import { agencies, hostMonths, salaryLines, salaryRuns, teamMembers, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { AGENCY_MIN_HOSTS, AGENCY_SHARE, CONVERT_RUPEES_PER_DIAMOND, salaryCoins, standing, TEAM_SHARES } from "../lib/salaryLevels";
import { DIAMOND_SHARE_PERCENT } from "./diamonds";
import { creditCash } from "./cash";
import { poolsOf } from "./hostMonth";
import { userSummary } from "./rooms";

// Monthly salaries. Staff open a finished month's sheet, check it, and pay it. Each host gets their level's salary minus
// what they converted from that month's pool (₹0.005 a diamond), as cash, or as coins +10% if they chose coins (read at
// payout). The rest of the pool lapses. Each owner gets 10% of their hosts' full level salaries, as cash, and the
// owner's team upline (BD, Admin, Super Admin) a share of the gift price of what those hosts earned (TEAM_SHARES).
// Paying is safe to repeat: every line is written once, so a run that stopped halfway picks up where it left off.

const IST_MONTH = sql<string>`to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM')`;
const day1 = (month: string) => `${month}-01`;

function hostPay(level: number, salaryRupees: number, converted: number, inCoins: boolean) {
  const grossPaise = salaryRupees * 100;
  const payPaise = Math.max(0, grossPaise - Math.round(converted * CONVERT_RUPEES_PER_DIAMOND * 100));
  return { grossPaise, payPaise, paidIn: level === 0 ? "NONE" : inCoins ? "COINS" : "CASH" };
}

async function isOver(month: string) {
  const [r] = (await db.execute<{ now: string }>(sql`select ${IST_MONTH} as now`)).rows;
  return month < r!.now;
}

// The sheet for a month: every host pool with what it pays, and each agency owner's bonus (flagged when fewer than
// AGENCY_MIN_HOSTS of their hosts reached a level). Paid lines are marked.
export async function salarySheet(month: string) {
  const [pools, paid, [run], owners] = await Promise.all([
    poolsOf(sql`${day1(month)}::date`, { pool: sql`true`, mic: sql`true` }),
    db.select().from(salaryLines).where(eq(salaryLines.month, day1(month))),
    db.select().from(salaryRuns).where(eq(salaryRuns.month, day1(month))),
    db.select({ agencyId: agencies.id, name: agencies.name, code: agencies.code, ownerId: agencies.ownerId }).from(agencies),
  ]);
  const ids = [...new Set([...pools.map((p) => p.userId), ...owners.map((o) => o.ownerId)])];
  const people = new Map((ids.length ? await db.select({ ...userSummary, publicId: users.publicId, salaryInCoins: users.salaryInCoins }).from(users).where(inArray(users.id, ids)) : []).map((u) => [u.userId, u]));
  const agencyOf = new Map(owners.map((o) => [o.agencyId, o]));
  const done = new Map(paid.map((l) => [`${l.kind}|${l.userId}|${l.agencyId}`, l]));

  const hosts = pools
    .filter((p) => p.diamonds > 0)
    .map((p) => {
      const line = done.get(`HOST|${p.userId}|${p.agencyId}`);
      const { salaryInCoins, ...user } = people.get(p.userId)!;
      const pay = line ? { grossPaise: line.grossPaise, payPaise: line.payPaise, paidIn: line.paidIn } : hostPay(p.level, p.salary, p.converted, salaryInCoins);
      return {
        user,
        agency: agencyOf.get(p.agencyId)!,
        sheet: p.sheet,
        level: line?.level ?? p.level,
        diamonds: p.diamonds,
        micMinutes: p.micMinutes,
        validDays: p.validDays,
        converted: line?.convertedDiamonds ?? p.converted,
        ...pay,
        // Months paid before January 2027 gave +20%.
        coins: pay.paidIn !== "COINS" ? 0 : line && month < "2027-01" ? Math.floor(line.payPaise * 1.2) : salaryCoins(pay.payPaise),
        paid: !!line,
      };
    })
    .sort((a, b) => b.diamonds - a.diamonds);

  const byAgency = new Map<string, { gross: number; leveled: number }>();
  for (const h of hosts) {
    const t = byAgency.get(h.agency.agencyId) ?? { gross: 0, leveled: 0 };
    byAgency.set(h.agency.agencyId, { gross: t.gross + h.grossPaise, leveled: t.leveled + (h.level > 0 ? 1 : 0) });
  }
  const ownerLines = [...byAgency].map(([agencyId, { gross, leveled }]) => {
    const a = agencyOf.get(agencyId)!;
    const line = done.get(`OWNER|${a.ownerId}|${agencyId}`);
    const { salaryInCoins: _, ...user } = people.get(a.ownerId)!;
    return { user, agency: a, payPaise: line?.payPaise ?? Math.round(gross * AGENCY_SHARE), leveledHosts: leveled, belowMinimum: leveled < AGENCY_MIN_HOSTS, paid: !!line };
  });

  const team = (await teamLines(month)).map((t) => ({ ...t, paid: done.has(`${t.kind}|${t.userId}|${t.agencyId}`) }));
  const teamPeople = new Map((team.length ? await db.select({ ...userSummary, publicId: users.publicId }).from(users).where(inArray(users.id, [...new Set(team.map((t) => t.userId))])) : []).map((u) => [u.userId, u]));
  const teamOut = team.map((t) => ({ user: teamPeople.get(t.userId)!, agency: agencyOf.get(t.agencyId)!, role: t.kind, giftPaise: t.giftPaise, payPaise: done.get(`${t.kind}|${t.userId}|${t.agencyId}`)?.payPaise ?? t.payPaise, paid: t.paid }));

  return { month, over: await isOver(month), run: run ?? null, hosts, owners: ownerLines, team: teamOut, agencyMinHosts: AGENCY_MIN_HOSTS };
}

// The month's team commission: for each agency, the gift price of every diamond its hosts earned (diamonds are
// DIAMOND_SHARE_PERCENT of the coins, 1 coin = 1 paise), and the first approved BD, Admin and Super Admin above its owner.
// shortcut: host pools also hold room-reward diamonds, so those count as gifts here; split them out if that matters.
async function teamLines(month: string) {
  const { rows } = await db.execute<{ agency_id: string; owner_id: string; earned: number }>(sql`
    select h.agency_id, a.owner_id, sum(h.earned)::float8 as earned from ${hostMonths} h join ${agencies} a on a.id = h.agency_id
    where h.month = ${day1(month)} group by h.agency_id, a.owner_id having sum(h.earned) > 0`);
  if (!rows.length) return [];
  const tree = new Map((await db.select({ userId: teamMembers.userId, role: teamMembers.role, parentId: teamMembers.parentId }).from(teamMembers).where(eq(teamMembers.status, "APPROVED"))).map((m) => [m.userId, m]));
  const out: { kind: keyof typeof TEAM_SHARES; userId: string; agencyId: string; giftPaise: number; payPaise: number }[] = [];
  for (const r of rows) {
    const giftPaise = Math.round((Number(r.earned) * 100) / DIAMOND_SHARE_PERCENT);
    const found = new Set<string>();
    for (let id = tree.get(r.owner_id)?.parentId, hops = 0; id && hops < 20; id = tree.get(id)?.parentId, hops++) {
      const role = tree.get(id)?.role;
      if (role && role in TEAM_SHARES && !found.has(role)) {
        found.add(role);
        const kind = role as keyof typeof TEAM_SHARES;
        out.push({ kind, userId: id, agencyId: r.agency_id, giftPaise, payPaise: Math.round(giftPaise * TEAM_SHARES[kind]) });
      }
    }
  }
  return out;
}

// My team this month, live (the app's My team screen, for a Super Admin, Admin or BD): everyone under me at every
// depth, the gift revenue of the agencies under each of them (what their hosts received, at the price senders paid),
// and my commission so far. It's an estimate until the month is paid: the same numbers payMonth uses.
export async function teamMonth(user: User) {
  const [me] = await db.select().from(teamMembers).where(eq(teamMembers.userId, user.id));
  if (me?.status !== "APPROVED" || !(me.role in TEAM_SHARES)) throw new AppError("NOT_TEAM_LEAD", 403, "Only a Super Admin, Admin or BD can see this");
  const { rows: [m] } = await db.execute<{ month: string }>(sql`select ${IST_MONTH} as month`);
  const month = m!.month;
  const all = await db
    .select({ ...userSummary, publicId: users.publicId, role: teamMembers.role, parentId: teamMembers.parentId, agencyName: teamMembers.agencyName })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.status, "APPROVED"));
  const kids = new Map<string, typeof all>();
  for (const a of all) if (a.parentId) kids.set(a.parentId, [...(kids.get(a.parentId) ?? []), a]);
  const { rows } = await db.execute<{ owner_id: string; earned: number; hosts: number }>(sql`
    select a.owner_id, sum(h.earned)::float8 as earned, count(*) filter (where h.earned > 0)::int as hosts
    from ${hostMonths} h join ${agencies} a on a.id = h.agency_id where h.month = ${day1(month)} group by a.owner_id`);
  const own = new Map(rows.map((r) => [r.owner_id, { paise: Math.round((Number(r.earned) * 100) / DIAMOND_SHARE_PERCENT), hosts: r.hosts }]));
  // Depth-first from me: each member's revenue is their own agency's plus everyone's under them.
  const members: ((typeof all)[number] & { depth: number; revenueRupees: number; hosts: number })[] = [];
  const walk = (id: string, depth: number, seen: Set<string>): { paise: number; hosts: number } => {
    let paise = 0, hosts = 0;
    for (const k of kids.get(id) ?? []) {
      if (seen.has(k.userId)) continue; // a loop in the tree would never end
      seen.add(k.userId);
      const at = members.push({ ...k, depth, revenueRupees: 0, hosts: 0 }) - 1;
      const o = own.get(k.userId) ?? { paise: 0, hosts: 0 };
      const below = walk(k.userId, depth + 1, seen);
      members[at]!.revenueRupees = (o.paise + below.paise) / 100;
      members[at]!.hosts = o.hosts + below.hosts;
      paise += o.paise + below.paise;
      hosts += o.hosts + below.hosts;
    }
    return { paise, hosts };
  };
  const total = walk(user.id, 0, new Set([user.id]));
  const mine = (await teamLines(month)).filter((l) => l.userId === user.id).reduce((s, l) => s + l.payPaise, 0);
  return {
    month,
    role: me.role,
    sharePercent: TEAM_SHARES[me.role as keyof typeof TEAM_SHARES] * 100,
    revenueRupees: total.paise / 100,
    commissionRupees: mine / 100,
    hosts: total.hosts,
    agencies: members.filter((x) => x.role === "AGENCY").length,
    members,
  };
}

export async function payMonth(staff: User, month: string) {
  if (!(await isOver(month))) throw new AppError("MONTH_NOT_OVER", 409, "This month isn't over yet");
  const [run] = await db.insert(salaryRuns).values({ month: day1(month), startedBy: staff.id }).onConflictDoNothing().returning();
  const [existing] = run ? [run] : await db.select().from(salaryRuns).where(eq(salaryRuns.month, day1(month)));
  if (existing?.finishedAt) throw new AppError("ALREADY_PAID", 409, "This month was already paid");

  const pools = await poolsOf(sql`${day1(month)}::date`, { pool: sql`settled_at is null`, mic: sql`true` });
  for (const p of pools) {
    if (p.diamonds <= 0) continue; // mic time alone reaches no level
    await db.transaction(async (tx) => {
      // Lock order as in conversions: coin wallet, then the pool.
      await tx.select({ id: walletAccounts.userId }).from(walletAccounts).where(eq(walletAccounts.userId, p.userId)).for("update");
      const key = and(eq(hostMonths.userId, p.userId), eq(hostMonths.agencyId, p.agencyId), eq(hostMonths.month, day1(month)));
      const [pool] = await tx.select().from(hostMonths).where(key).for("update");
      if (!pool || pool.settledAt) return;
      const s = standing(pool.earned, p.micMinutes, p.sheet, p.validDays);
      const [u] = await tx.select({ inCoins: users.salaryInCoins }).from(users).where(eq(users.id, p.userId));
      const pay = hostPay(s.level, s.salary, pool.converted, !!u?.inCoins);
      const [line] = await tx
        .insert(salaryLines)
        .values({ month: day1(month), userId: p.userId, agencyId: p.agencyId, kind: "HOST", level: s.level, diamonds: pool.earned, micMinutes: p.micMinutes, convertedDiamonds: pool.converted, ...pay })
        .returning();
      if (pay.payPaise > 0 && pay.paidIn === "COINS") {
        const coins = salaryCoins(pay.payPaise);
        await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${coins}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, p.userId));
        await tx.insert(walletLedger).values({ userId: p.userId, entryType: "SALARY", amount: coins, referenceType: "SALARY_LINE", referenceId: String(line!.id) });
      }
      if (pay.payPaise > 0 && pay.paidIn === "CASH") await creditCash(tx, p.userId, pay.payPaise, "SALARY", "SALARY_LINE", String(line!.id));
      await tx.update(hostMonths).set({ settledAt: new Date() }).where(key);
    });
  }

  // Owner bonuses from the host lines now on record (also those paid by an earlier, interrupted run).
  const { rows } = await db.execute<{ agency_id: string; owner_id: string; gross: number }>(sql`
    select l.agency_id, a.owner_id, sum(l.gross_paise)::float8 as gross from ${salaryLines} l join ${agencies} a on a.id = l.agency_id
    where l.month = ${day1(month)} and l.kind = 'HOST' group by l.agency_id, a.owner_id`);
  for (const r of rows) {
    const payPaise = Math.round(Number(r.gross) * AGENCY_SHARE);
    try {
      await db.transaction(async (tx) => {
        const [line] = await tx
          .insert(salaryLines)
          .values({ month: day1(month), userId: r.owner_id, agencyId: r.agency_id, kind: "OWNER", level: 0, diamonds: 0, micMinutes: 0, grossPaise: payPaise, convertedDiamonds: 0, payPaise, paidIn: "CASH" })
          .returning();
        if (payPaise > 0) await creditCash(tx, r.owner_id, payPaise, "AGENCY_BONUS", "SALARY_LINE", String(line!.id));
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // already paid by an earlier run
    }
  }
  for (const t of await teamLines(month)) {
    try {
      await db.transaction(async (tx) => {
        const [line] = await tx
          .insert(salaryLines)
          .values({ month: day1(month), userId: t.userId, agencyId: t.agencyId, kind: t.kind, level: 0, diamonds: 0, micMinutes: 0, grossPaise: t.giftPaise, convertedDiamonds: 0, payPaise: t.payPaise, paidIn: "CASH" })
          .returning();
        if (t.payPaise > 0) await creditCash(tx, t.userId, t.payPaise, "TEAM_COMMISSION", "SALARY_LINE", String(line!.id));
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // already paid by an earlier run
    }
  }
  await db.update(salaryRuns).set({ finishedAt: new Date() }).where(eq(salaryRuns.month, day1(month)));
  return salarySheet(month);
}
