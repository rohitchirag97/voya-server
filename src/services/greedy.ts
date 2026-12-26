import { randomInt } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { greedyBets, greedyRounds, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { io, userChannel } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { dealRound, dealShown, handName, poolPayouts } from "../lib/teenPatti";
import { announceWin } from "./gameWins";
import { maskHidden } from "./svip";

// The 8 things you can bet on. A winning item always pays its own multiplier; weight is how often it wins alone.
// Ids are stored in bets and results, so names/art can change freely but ids and odds must not.
export const ITEMS = [
  { id: 0, mult: 5, weight: 1945 },
  { id: 1, mult: 5, weight: 1945 },
  { id: 2, mult: 5, weight: 1945 },
  { id: 3, mult: 5, weight: 1945 },
  { id: 4, mult: 10, weight: 967 },
  { id: 5, mult: 15, weight: 640 },
  { id: 6, mult: 25, weight: 379 },
  { id: 7, mult: 45, weight: 205 },
] as const;

// What a round can land on: one item, or a special where a whole group wins at once. Stored in greedy_rounds.result_item.
// Fixed odds: for every item, (its own weight + its special's weight) / total × mult ≈ 98% back, so no item is a
// better bet than another. Specials hit about 1 round in 357. Never pick the result from what people bet.
export const OUTCOMES = [
  ...ITEMS.map((i) => ({ id: i.id, wins: [i.id] as number[], weight: i.weight, special: false })),
  { id: 8, wins: [0, 1, 2, 3], weight: 15, special: true }, // all ×5 items win
  { id: 9, wins: [4, 5, 6, 7], weight: 13, special: true }, // all big items win
];

// Fortune Wheel: Marigold ×1.95 and Lotus ×1.95, each landing just under half the time and returning 97.4% of what is
// bet (×2 was 99.95%, so backing both was nearly free: changed 2026-12-08);
// and the Golden Elephant ×50, kept rare on purpose (the owner's choice): 1 round in 1,920, so with 30 s rounds (20 s
// betting + 10 s reveal) about 1.5 a day. It returns only ~2.6% of what is bet on it. Changing the round length changes
// how often it lands per day. No specials.
export const FORTUNE_ITEMS = [
  { id: 0, mult: 1.95, weight: 11_514 },
  { id: 1, mult: 1.95, weight: 11_514 },
  { id: 2, mult: 50, weight: 12 }, // of 23,040
] as const;
const FORTUNE_OUTCOMES = FORTUNE_ITEMS.map((i) => ({ id: i.id, wins: [i.id] as number[], weight: i.weight, special: false }));
// Derby Racing: 5 horses, each wins 1 race in 5 and pays ×3, so 60% back on every horse (the owner's choice, 2026-12-08: it was
// ×3.2 = 64%, and 3 horses at ×1.9 = 63.3% on 2026-12-05; the other games return 96-98%). A player backs at most 3 horses a race.
// A winning bet pays floor(amount × mult), so tiny bets lose the fraction.
export const DERBY_ITEMS = [
  { id: 0, mult: 3, weight: 1 },
  { id: 1, mult: 3, weight: 1 },
  { id: 2, mult: 3, weight: 1 },
  { id: 3, mult: 3, weight: 1 },
  { id: 4, mult: 3, weight: 1 },
] as const;
const DERBY_OUTCOMES = DERBY_ITEMS.map((i) => ({ id: i.id, wins: [i.id] as number[], weight: i.weight, special: false }));

// Card games: three hands of Teen Patti cards, the best hand wins (ties are dealt again, so each wins 1 round in 3).
// Lion · Leopard · Tiger: all cards hidden, a winner pays ×3, so 100% back (the owner's choice, 2026-12-26).
// Teen Patti: the first card of each hand shows before betting, so the hands aren't equal; it pays from a shared pot
// instead (lib/teenPatti.ts poolPayouts: winners split the losing bets minus 5%), which can't be gamed by the shown card.
const CARD_ITEMS = [0, 1, 2].map((id) => ({ id, mult: 3, weight: 1 }));
const POT_ITEMS = [0, 1, 2].map((id) => ({ id, mult: 0, weight: 1 })); // mult 0: paid from the pot, not a multiplier
const cardOutcomes = (items: readonly Item[]) => items.map((i) => ({ id: i.id, wins: [i.id], weight: i.weight, special: false }));

type Item = { id: number; mult: number; weight: number };
type Outcome = { id: number; wins: number[]; weight: number; special: boolean };
// maxPicks: how many different picks one player may back in a round (none: all of them).
// cards: a card game ("shown": one card of each hand is dealt and shown when betting opens). pool: paid from a shared pot.
type Skin = { names: readonly string[]; specials: readonly { name: string; blurb: string }[]; items: readonly Item[]; outcomes: readonly Outcome[]; betMs: number; maxPicks?: number; cards?: "shown" | "hidden"; pool?: boolean; chips?: readonly number[]; livePots?: boolean };

// Each game has its own rounds, history and leaderboard. Jungle and Galaxy are skins over the same 8-item odds; the
// Fortune Wheel has its own 3 picks. Names by item id, then the specials.
export const GAMES: Record<"jungle" | "galaxy" | "fortune" | "derby" | "food" | "teenpatti" | "lions", Skin> = {
  jungle: {
    names: ["Rabbit", "Monkey", "Parrot", "Turtle", "Zebra", "Elephant", "Rhino", "Lion"],
    specials: [{ name: "Meadow", blurb: "All small animals win" }, { name: "Kingdom", blurb: "All big animals win" }],
    items: ITEMS,
    outcomes: OUTCOMES,
    betMs: Number(process.env.GREEDY_BET_MS ?? 30_000),
  },
  galaxy: {
    names: ["Mercury", "Venus", "Earth", "Mars", "Neptune", "Uranus", "Jupiter", "Saturn"],
    specials: [{ name: "Inner Orbit", blurb: "All inner planets win" }, { name: "Giants", blurb: "All giant planets win" }],
    items: ITEMS,
    outcomes: OUTCOMES,
    betMs: Number(process.env.GREEDY_BET_MS ?? 30_000),
  },
  fortune: { names: ["Marigold", "Lotus", "Golden Elephant"], specials: [], items: FORTUNE_ITEMS, outcomes: FORTUNE_OUTCOMES, betMs: Number(process.env.FORTUNE_BET_MS ?? 20_000) },
  derby: { names: ["Toofan", "Bijli", "Sultan", "Badal", "Chetak"], specials: [], items: DERBY_ITEMS, outcomes: DERBY_OUTCOMES, betMs: Number(process.env.DERBY_BET_MS ?? 20_000), maxPicks: 3 },
  // Same odds as Jungle and Galaxy, its own rounds: sweets ×5, then the big plates.
  food: {
    names: ["Strawberry", "Mango", "Donut", "Cupcake", "Fries", "Burger", "Sushi", "Cake"],
    specials: [{ name: "Sweet Treats", blurb: "All sweets win" }, { name: "Pizza Party", blurb: "All big plates win" }],
    items: ITEMS,
    outcomes: OUTCOMES,
    betMs: Number(process.env.GREEDY_BET_MS ?? 30_000),
    chips: [600, 3000, 30_000, 300_000, 600_000],
    livePots: true, // the Food board shows everyone's total this round
  },
  teenpatti: { names: ["Green", "Blue", "Red"], specials: [], items: POT_ITEMS, outcomes: cardOutcomes(POT_ITEMS), betMs: Number(process.env.CARDS_BET_MS ?? 15_000), cards: "shown", pool: true, chips: [3000, 30_000, 300_000, 600_000] },
  lions: { names: ["Lion", "Leopard", "Tiger"], specials: [], items: CARD_ITEMS, outcomes: cardOutcomes(CARD_ITEMS), betMs: Number(process.env.CARDS_BET_MS ?? 15_000), cards: "hidden", chips: [1000, 10_000, 50_000, 100_000] },
};
export type Game = keyof typeof GAMES;
export const gameSchema = z.enum(["jungle", "galaxy", "fortune", "derby", "food", "teenpatti", "lions"]).default("jungle");
export const channel = (game: Game) => `game:greedy:${game}`;
export const CHIPS = [100, 1000, 10000, 100000] as const; // quick picks; any amount from 1 to MAX_ITEM_BET is allowed
// Per user, per animal, per round. ×45 of this must fit the int wallet columns.
export const MAX_ITEM_BET = 10_000_000;
export const REVEAL_MS = 10_000; // spin animation + winners board before the next round
const WINNERS_SHOWN = 50;

export const betSchema = z.object({
  roundId: z.number().int().positive(),
  item: z.number().int().min(0).max(ITEMS.length - 1),
  amount: z.number().int().min(1).max(MAX_ITEM_BET),
});

export function draw(game: Game = "jungle") {
  const { outcomes } = GAMES[game];
  let r = randomInt(outcomes.reduce((s, o) => s + o.weight, 0));
  return outcomes.find((o) => (r -= o.weight) < 0)!;
}

// The exact share of what is bet that comes back, for each item (tests and the help page).
export function rtp(game: Game) {
  const { items, outcomes } = GAMES[game];
  const total = outcomes.reduce((s, o) => s + o.weight, 0);
  return items.map((i) => (outcomes.filter((o) => o.wins.includes(i.id)).reduce((s, o) => s + o.weight, 0) / total) * i.mult);
}

const balanceOf = async (userId: string) =>
  (await db.select({ b: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)))[0]?.b ?? 0;

export const historySchema = z.object({ before: z.number().int().positive().optional(), game: gameSchema });

// "Bet b won in round r" for every outcome of the game. Built from constants only, so safe to inline.
const betWonSql = (game: Game) =>
  sql.raw(GAMES[game].outcomes.map((o) => `(r.result_item = ${o.id} and b.item in (${o.wins.join(",")}))`).join(" or "));

// What bets b (joined to rounds r) paid back, summed. Built from constants only, so safe to inline.
const wonSql = (game: Game) =>
  GAMES[game].pool
    ? sql`coalesce(sum(b.payout), 0)::float8`
    : sql`coalesce(sum(floor(b.amount::bigint * ${sql.raw(`(array[${GAMES[game].items.map((i) => i.mult).join(",")}])`)}[b.item + 1])) filter (where ${betWonSql(game)}), 0)::float8`;

// Totals bet on each pick of an open round (shared-pot games show them live).
const potsOf = async (roundId: number, picks: number) => {
  const rows = await db.select({ item: greedyBets.item, total: sql<number>`sum(${greedyBets.amount})::float8` }).from(greedyBets).where(eq(greedyBets.roundId, roundId)).groupBy(greedyBets.item);
  return Array.from({ length: picks }, (_, i) => rows.find((r) => r.item === i)?.total ?? 0);
};

// Past results of one game, newest first, a page at a time: pass the last roundId you have as `before` for the next page.
// `winners`: how many players won something in that round.
export async function history(before?: number, limit = 50, game: Game = "jungle") {
  const rows = await db
    .select({ roundId: greedyRounds.id, number: greedyRounds.number, item: greedyRounds.resultItem, cards: greedyRounds.cards, at: greedyRounds.settledAt })
    .from(greedyRounds)
    .where(and(eq(greedyRounds.game, game), isNotNull(greedyRounds.settledAt), before ? lt(greedyRounds.id, before) : undefined))
    .orderBy(desc(greedyRounds.id))
    .limit(limit + 1);
  const rounds = rows.slice(0, limit);
  const counts = new Map<number, number>();
  if (rounds.length) {
    const { rows: won } = await db.execute<{ roundId: string; n: number }>(sql`
      select b.round_id as "roundId", count(distinct b.user_id)::int as n
      from ${greedyBets} b join ${greedyRounds} r on r.id = b.round_id
      where b.round_id in (${sql.join(rounds.map((x) => sql`${x.roundId}`), sql`, `)}) and (${betWonSql(game)})
      group by b.round_id`);
    for (const w of won) counts.set(Number(w.roundId), w.n);
  }
  return { rounds: rounds.map((x) => ({ ...x, winners: counts.get(x.roundId) ?? 0 })), more: rows.length > limit };
}

// Everything the game screen needs on open or reconnect, named for the given game.
export async function getState(userId: string, game: Game = "jungle") {
  const skin = GAMES[game];
  const [round] = await db
    .select()
    .from(greedyRounds)
    .where(and(eq(greedyRounds.game, game), isNull(greedyRounds.settledAt)))
    .orderBy(desc(greedyRounds.id))
    .limit(1);
  const myBets = round
    ? await db
        .select({ item: greedyBets.item, amount: greedyBets.amount })
        .from(greedyBets)
        .where(and(eq(greedyBets.roundId, round.id), eq(greedyBets.userId, userId)))
    : [];
  // Today's profit in this game for this player (India day): what came back minus what was bet.
  const [today] = (
    await db.execute<{ bet: number; won: number }>(sql`
      select coalesce(sum(b.amount), 0)::float8 as bet, ${wonSql(game)} as won
      from ${greedyBets} b join ${greedyRounds} r on r.id = b.round_id
      where r.game = ${game} and b.user_id = ${userId} and r.created_at >= ${dayStart} and r.settled_at is not null`)
  ).rows;
  return {
    game,
    cards: skin.cards ?? null,
    pool: !!skin.pool,
    today: { bet: today?.bet ?? 0, won: today?.won ?? 0 },
    pots: round && (skin.pool || skin.livePots) ? await potsOf(round.id, skin.items.length) : null,
    items: skin.items.map(({ id, mult }) => ({ id, mult, name: skin.names[id] })),
    outcomes: skin.outcomes.map(({ weight, ...o }) =>
      o.special ? { ...o, ...skin.specials[o.id - skin.items.length]! } : { ...o, name: skin.names[o.id] },
    ),
    chips: skin.chips ?? CHIPS,
    maxBet: MAX_ITEM_BET,
    profile: (await db.select({ displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId)))[0] ?? null,
    maxPicks: skin.maxPicks ?? skin.items.length,
    me: userId,
    round: round ? { roundId: round.id, number: round.number, betEndsAt: round.betEndsAt, shown: skin.cards === "shown" ? round.cards?.map((h) => h[0]) : undefined } : null,
    serverNow: new Date(),
    myBets,
    balance: await balanceOf(userId),
    history: (await history(undefined, 20, game)).rounds,
  };
}

// The day runs midnight to midnight in India; nothing is deleted, "today" is just the rounds started since 12 AM.
const DAY_TZ = "Asia/Kolkata";
const dayStart = sql`(date_trunc('day', now() at time zone ${DAY_TZ}) at time zone ${DAY_TZ})`;
const monthStart = sql`(date_trunc('month', now() at time zone ${DAY_TZ}) at time zone ${DAY_TZ})`;
const LEADERBOARD_SIZE = 100;
export const periodSchema = z.enum(["day", "month"]).default("day");

// Everyone who bet in this game this day (or month, India time), ranked by what they won in it. A round counts when it
// started.
export async function todayLeaderboard(userId: string, game: Game = "jungle", period: "day" | "month" = "day") {
  const from = period === "month" ? monthStart : dayStart;
  const next = period === "month" ? sql`interval '1 month'` : sql`interval '1 day'`;
  const { rows } = await db.execute<{ userId: string; displayName: string | null; avatarUrl: string | null; won: number; bet: number; rank: number }>(sql`
    with totals as (
      select b.user_id,
        sum(b.amount)::float8 as bet,
        ${wonSql(game)} as won
      from ${greedyBets} b join ${greedyRounds} r on r.id = b.round_id
      where r.game = ${game} and r.created_at >= ${from}
      group by b.user_id
    ), ranked as (select *, rank() over (order by won desc)::int as rank from totals)
    select ranked.user_id as "userId", u.display_name as "displayName", u.avatar_url as "avatarUrl", ranked.won, ranked.bet, ranked.rank
    from ranked join ${users} u on u.id = ranked.user_id
    where ranked.rank <= ${LEADERBOARD_SIZE} or ranked.user_id = ${userId}
    order by ranked.rank, ranked.user_id`);
  const [{ resetsAt, players }] = (
    await db.execute<{ resetsAt: Date; players: number }>(sql`
      select (${from} + ${next}) as "resetsAt",
        (select count(distinct b.user_id)::int from ${greedyBets} b join ${greedyRounds} r on r.id = b.round_id where r.game = ${game} and r.created_at >= ${from}) as players`)
  ).rows as [{ resetsAt: Date; players: number }];
  const top = rows.filter((r) => r.rank <= LEADERBOARD_SIZE).slice(0, LEADERBOARD_SIZE);
  return { players, resetsAt, rows: await maskHidden(top, userId), me: rows.find((r) => r.userId === userId) ?? null };
}

export async function placeBet(user: User, input: z.infer<typeof betSchema>) {
  const r = await placeBetTx(user, input);
  const skin = GAMES[r.game];
  if (skin.pool || skin.livePots) io.to(channel(r.game)).emit("greedy:pots", { roundId: r.roundId, pots: await potsOf(r.roundId, skin.items.length) });
  const { game: _g, ...out } = r;
  return out;
}

async function placeBetTx(user: User, input: z.infer<typeof betSchema>) {
  assertCanParticipate(user);
  rateLimit(`greedy:${user.id}`, 30, 10_000);
  // shortcut: no idempotency key, so the client must never auto-retry a bet; add one if a retry path is ever built.
  return db.transaction(async (tx) => {
    // Lock order: round -> wallet. Settlement takes the round FOR UPDATE, so it waits for in-flight bets,
    // and a bet that waited re-checks settled_at and is refused.
    const [round] = await tx
      .select({ id: greedyRounds.id, game: greedyRounds.game })
      .from(greedyRounds)
      .where(and(eq(greedyRounds.id, input.roundId), isNull(greedyRounds.settledAt), gt(greedyRounds.betEndsAt, sql`now()`)))
      .for("share");
    if (!round) throw new AppError("BETTING_CLOSED", 409, "Betting is closed for this round");
    const skin = GAMES[round.game as Game];
    if (input.item >= skin.items.length) throw new AppError("VALIDATION_ERROR", 400, "No such pick in this game");
    if (skin.maxPicks) {
      // One player's bets in a round go one at a time here, so two new picks can't both slip under the limit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`greedy:${round.id}:${user.id}`}))`);
      const picked = await tx.select({ item: greedyBets.item }).from(greedyBets).where(and(eq(greedyBets.roundId, round.id), eq(greedyBets.userId, user.id)));
      if (!picked.some((b) => b.item === input.item) && picked.length >= skin.maxPicks)
        throw new AppError("PICK_LIMIT", 409, `You can back up to ${skin.maxPicks} at a time`);
    }

    const [wallet] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${input.amount}`, version: sql`${walletAccounts.version} + 1` })
      .where(and(eq(walletAccounts.userId, user.id), gte(walletAccounts.balance, input.amount)))
      .returning();
    if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402);

    const [bet] = await tx
      .insert(greedyBets)
      .values({ roundId: round.id, userId: user.id, item: input.item, amount: input.amount })
      .onConflictDoUpdate({ target: [greedyBets.roundId, greedyBets.userId, greedyBets.item], set: { amount: sql`${greedyBets.amount} + ${input.amount}` } })
      .returning();
    if (bet!.amount > MAX_ITEM_BET) throw new AppError("BET_LIMIT", 409, `Max ${MAX_ITEM_BET.toLocaleString("en-IN")} coins per pick each round`); // rolls back the debit
    await tx
      .insert(walletLedger)
      .values({ userId: user.id, entryType: "GREEDY_BET", amount: -input.amount, referenceType: "GREEDY_ROUND", referenceId: String(round.id) });
    return { roundId: round.id, game: round.game as Game, item: bet!.item, itemTotal: bet!.amount, balance: wallet.balance };
  });
}

export async function openRound(game: Game = "jungle") {
  // Round numbers count per game and start again from 1 at midnight India time (the leaderboard's day). Only this game's
  // loop inserts its rounds, so count + 1 cannot race.
  const number = sql<number>`(select count(*) + 1 from ${greedyRounds} where ${greedyRounds.game} = ${game} and ${greedyRounds.createdAt} >= ${dayStart})`;
  const shown = GAMES[game].cards === "shown" ? dealShown() : undefined;
  const [round] = await db
    .insert(greedyRounds)
    .values({ game, number, betEndsAt: new Date(Date.now() + GAMES[game].betMs), cards: shown?.map((c) => [c]) })
    .returning();
  io.to(channel(game)).emit("greedy:round", { roundId: round!.id, number: round!.number, betEndsAt: round!.betEndsAt, serverNow: new Date(), shown });
  return round!;
}

// Draws the result and pays every winner in one transaction; a second call on the same round is a no-op.
// forcedOutcome is for tests only.
export async function settleRound(roundId: number, forcedOutcome?: number) {
  return db.transaction(async (tx) => {
    const [round] = await tx.select().from(greedyRounds).where(eq(greedyRounds.id, roundId)).for("update");
    if (!round || round.settledAt) return null;
    const skin = GAMES[round.game as Game];
    // Card games: the deal decides the winner (forcedOutcome deals again until that hand wins: tests only).
    let hands: number[][] | null = null;
    let outcome: Outcome;
    if (skin.cards) {
      const shown = round.cards?.map((h) => h[0]!);
      let d = dealRound(shown);
      while (forcedOutcome !== undefined && d.winner !== forcedOutcome) d = dealRound(shown);
      hands = d.hands;
      outcome = skin.outcomes[d.winner]!;
    } else outcome = forcedOutcome === undefined ? draw(round.game as Game) : skin.outcomes[forcedOutcome]!;
    const bets = await tx
      .select({ userId: greedyBets.userId, item: greedyBets.item, amount: greedyBets.amount })
      .from(greedyBets)
      .where(and(eq(greedyBets.roundId, roundId), skin.pool ? undefined : inArray(greedyBets.item, outcome.wins)))
      .orderBy(asc(greedyBets.userId)); // fixed wallet lock order

    // A special can pay one player on several animals; they get one credit for the total.
    const payouts = new Map<string, number>();
    if (skin.pool) {
      const paid = poolPayouts(bets, outcome.id);
      for (const [i, b] of bets.entries()) {
        await tx.update(greedyBets).set({ payout: paid[i]! }).where(and(eq(greedyBets.roundId, roundId), eq(greedyBets.userId, b.userId), eq(greedyBets.item, b.item)));
        if (paid[i]) payouts.set(b.userId, (payouts.get(b.userId) ?? 0) + paid[i]!);
      }
    } else for (const b of bets) payouts.set(b.userId, (payouts.get(b.userId) ?? 0) + Math.floor(b.amount * skin.items[b.item]!.mult));

    const winners: { userId: string; payout: number; balance: number }[] = [];
    for (const [userId, payout] of payouts) {
      const [w] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} + ${payout}`, version: sql`${walletAccounts.version} + 1` })
        .where(eq(walletAccounts.userId, userId))
        .returning({ balance: walletAccounts.balance });
      await tx.insert(walletLedger).values({ userId, entryType: "GREEDY_WIN", amount: payout, referenceType: "GREEDY_ROUND", referenceId: String(roundId) });
      winners.push({ userId, payout, balance: w!.balance });
    }
    await tx.update(greedyRounds).set({ resultItem: outcome.id, cards: hands ?? round.cards, settledAt: sql`now()` }).where(eq(greedyRounds.id, roundId));
    return { roundId, number: round.number, game: round.game as Game, item: outcome.id, wins: outcome.wins, winners, hands };
  });
}

export async function settleAndAnnounce(roundId: number, forcedOutcome?: number) {
  const result = await settleRound(roundId, forcedOutcome);
  if (!result) return;
  const top = result.winners.toSorted((a, b) => b.payout - a.payout).slice(0, WINNERS_SHOWN);
  const names = top.length
    ? await db.select({ userId: users.id, displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(inArray(users.id, top.map((w) => w.userId)))
    : [];
  // Personal wins first, so the screen knows "you won" by the time the spin lands.
  for (const w of result.winners) {
    io.to(userChannel(w.userId)).emit("greedy:win", { roundId, payout: w.payout, balance: w.balance });
    announceWin(w.userId, result.game, w.payout);
  }
  io.to(channel(result.game)).emit("greedy:result", {
    roundId,
    number: result.number, // per-game round number shown to players
    item: result.item, // outcome id: an item 0–7, or 8 / 9 for the two specials
    wins: result.wins, // the items that paid
    hands: result.hands ?? undefined, // card games: all three hands, and what each one is
    handNames: result.hands?.map(handName),
    nextAt: new Date(Date.now() + REVEAL_MS),
    // Biggest wins first; the list is capped, the totals are not.
    winners: top.map((w) => ({ ...names.find((n) => n.userId === w.userId), userId: w.userId, payout: w.payout })),
    winnerCount: result.winners.length,
    totalPayout: result.winners.reduce((s, w) => s + w.payout, 0),
  });
}

// shortcut: the loops run in this process, so only one server instance may run them; elect a leader (or a DB advisory lock) before scaling out.
export async function runGreedyLoop() {
  // Rounds a crash left open (any game) are settled now; their bets are honored.
  for (const r of await db.select({ id: greedyRounds.id }).from(greedyRounds).where(isNull(greedyRounds.settledAt))) {
    await settleAndAnnounce(r.id).catch(toSafeError);
  }
  await Promise.all((Object.keys(GAMES) as Game[]).map(runGame));
}

// One endless round loop per game; the games run side by side, independently.
async function runGame(game: Game) {
  for (;;) {
    try {
      // A round whose settle failed (crash, DB hiccup) would otherwise hold its bets until a restart: finish it first.
      const stale = await db
        .select({ id: greedyRounds.id })
        .from(greedyRounds)
        .where(and(eq(greedyRounds.game, game), isNull(greedyRounds.settledAt), lt(greedyRounds.betEndsAt, sql`now()`)));
      for (const r of stale) await settleAndAnnounce(r.id);
      const round = await openRound(game);
      await Bun.sleep(Math.max(0, round.betEndsAt.getTime() - Date.now()));
      await settleAndAnnounce(round.id);
      await Bun.sleep(REVEAL_MS);
    } catch (e) {
      toSafeError(e); // logs; keep the game alive
      await Bun.sleep(5_000);
    }
  }
}
