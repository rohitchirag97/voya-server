import { randomInt } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, isUniqueViolation } from "../db";
import { goatRuns, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { ladder, LEVELS, mult100, payoutOf, RTP, stepSafe, type Level } from "../lib/goat";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { announceWin } from "./gameWins";
import { balanceOf } from "./instantGame";

// Goat Dash: odds in lib/goat.ts. Every lane is drawn here with crypto randomness only when the goat steps into it,
// never from what was bet. Start takes the bet and makes the first hop; step hops one more lane; cash out pays.
export const CHIPS = [100, 1000, 10000, 100000] as const;
export const MAX_BET = 100_000;
const level = z.enum(Object.keys(LEVELS) as [Level, ...Level[]]);
export const startSchema = z.object({ level, amount: z.number().int().min(10).max(MAX_BET) });
// `lane`: the lane the page thinks it's on. A retry after a lost reply sends the old lane and gets the run back as it is.
export const stepSchema = z.object({ runId: z.string().uuid(), lane: z.number().int().min(0) });
export const cashSchema = z.object({ runId: z.string().uuid() });

type Run = typeof goatRuns.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const view = (r: Run) => ({ runId: r.id, level: r.level, amount: r.amount, lane: r.lane, status: r.status, payout: r.payout, mult: r.lane ? mult100(r.level, r.lane) : 0 });

const recent = (userId: string) =>
  db
    .select({ status: goatRuns.status, level: goatRuns.level, lane: goatRuns.lane })
    .from(goatRuns)
    .where(and(eq(goatRuns.userId, userId), sql`${goatRuns.status} <> 'OPEN'`))
    .orderBy(desc(goatRuns.createdAt))
    .limit(10)
    .then((rows) => rows.map((r) => (r.status === "CASHED" ? mult100(r.level, r.lane) : 0))); // 0 = hit

export async function getState(userId: string) {
  const [open] = await db.select().from(goatRuns).where(and(eq(goatRuns.userId, userId), eq(goatRuns.status, "OPEN")));
  return {
    chips: CHIPS,
    maxBet: MAX_BET,
    minBet: 10,
    rtp: RTP,
    levels: Object.fromEntries((Object.keys(LEVELS) as Level[]).map((k) => [k, { lanes: LEVELS[k].lanes, hit: LEVELS[k].hit, ladder: ladder(k) }])),
    run: open ? view(open) : null,
    recent: await recent(userId),
    balance: await balanceOf(userId),
  };
}

// Pays the run at its lane and closes it (inside the caller's transaction, with the run row locked).
async function pay(tx: Tx, r: Run) {
  const payout = payoutOf(r.amount, mult100(r.level, r.lane));
  await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${payout}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, r.userId));
  await tx.insert(walletLedger).values({ userId: r.userId, entryType: "GOAT_WIN", amount: payout, referenceType: "GOAT_RUN", referenceId: r.id });
  const [done] = await tx.update(goatRuns).set({ status: "CASHED", payout, endedAt: new Date() }).where(eq(goatRuns.id, r.id)).returning();
  return done!;
}

// One hop into the next lane: safe (and paid out if it was the last lane) or hit.
async function hop(tx: Tx, r: Run) {
  const next = r.lane + 1;
  if (!stepSafe(r.level, next, randomInt)) {
    const [lost] = await tx.update(goatRuns).set({ status: "LOST", endedAt: new Date() }).where(eq(goatRuns.id, r.id)).returning();
    return lost!;
  }
  const [moved] = await tx.update(goatRuns).set({ lane: next }).where(eq(goatRuns.id, r.id)).returning();
  return next === LEVELS[r.level].lanes ? pay(tx, moved!) : moved!;
}

async function finish(userId: string, r: Run) {
  if (r.status === "CASHED") announceWin(userId, "goat", r.payout);
  return { ...view(r), balance: await balanceOf(userId) };
}

export async function start(user: User, input: z.infer<typeof startSchema>) {
  assertCanParticipate(user);
  rateLimit(`goat:${user.id}`, 30, 10_000);
  try {
    const run = await db.transaction(async (tx) => {
      const [wallet] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} - ${input.amount}`, version: sql`${walletAccounts.version} + 1` })
        .where(and(eq(walletAccounts.userId, user.id), sql`${walletAccounts.balance} >= ${input.amount}`))
        .returning({ balance: walletAccounts.balance });
      if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402);
      const [r] = await tx.insert(goatRuns).values({ userId: user.id, level: input.level, amount: input.amount }).returning();
      await tx.insert(walletLedger).values({ userId: user.id, entryType: "GOAT_BET", amount: -input.amount, referenceType: "GOAT_RUN", referenceId: r!.id });
      return hop(tx, r!);
    });
    return finish(user.id, run);
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("RUN_OPEN", 409, "Finish your current run first");
    throw e;
  }
}

// Locks the player's run for this step or cash-out, so a double tap can't hop twice or pay twice.
async function locked(tx: Tx, userId: string, runId: string) {
  const [r] = await tx.select().from(goatRuns).where(and(eq(goatRuns.id, runId), eq(goatRuns.userId, userId))).for("update");
  if (!r) throw new AppError("NOT_FOUND", 404, "That run is gone");
  return r;
}

export async function step(user: User, input: z.infer<typeof stepSchema>) {
  rateLimit(`goat:${user.id}`, 30, 10_000);
  let moved = false;
  const run = await db.transaction(async (tx) => {
    const r = await locked(tx, user.id, input.runId);
    if (r.status !== "OPEN" || r.lane !== input.lane) return r; // already moved or over (a retry): just report it
    moved = true;
    return hop(tx, r);
  });
  return moved ? finish(user.id, run) : { ...view(run), balance: await balanceOf(user.id) };
}

export async function cashOut(user: User, input: z.infer<typeof cashSchema>) {
  let paid = false;
  const run = await db.transaction(async (tx) => {
    const r = await locked(tx, user.id, input.runId);
    if (r.status !== "OPEN") return r; // a retry: it's already settled
    paid = true;
    return pay(tx, r);
  });
  return paid ? finish(user.id, run) : { ...view(run), balance: await balanceOf(user.id) };
}
