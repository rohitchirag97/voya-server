// Horn Clash: a free 2-player lane-push game (rams vs bulls). Pure rules and physics; services/hornClash.ts runs matches.
//
// Each lane runs from side 0's gate (x = 0) to side 1's gate (x = LEN). Side 0 walks toward +x and side 1 toward -x.
// Neither side can walk through the other, so a lane always holds side 0's animals first and then side 1's. When the
// two front animals touch, each side's touching line (its "chain") pushes as one. The heavier chain wins, and the
// bigger the weight gap, the faster it pushes. An animal that walks out through the far gate scores its weight. One
// pushed back out through its own gate is knocked out and scores nothing.

export const LANES = 5;
export const LEN = 1000;
export const SPEED = 130; // units a second when walking freely; the field takes about 7.5 s to cross
export const TICK_MS = 100;
export const COOLDOWN_MS = 1500;
export const TARGET = 25;
export const MATCH_MS = 120_000;
export const COUNTDOWN_MS = 3000;
export const HAND = 3;
export const SIZE = [0, 100, 125, 150] as const; // body length by weight (the page draws them this size)
const half = (w: Weight) => SIZE[w] / 2;

export type Weight = 1 | 2 | 3;
export type Side = 0 | 1;
export type Animal = { id: number; side: Side; w: Weight; lane: number; x: number };
export type Player = { userId: string; displayName: string | null; avatarUrl: string | null };
export type Reason = "POINTS" | "TIME" | "LEFT";
export type HornState = {
  v: number;
  phase: "lobby" | "countdown" | "playing" | "finished";
  lobby: Player[];
  players: Player[]; // [0] plays the Rams (side 0), [1] the Bulls (side 1)
  score: [number, number];
  hands: [Weight[], Weight[]];
  next: [Weight, Weight];
  readyAt: [number, number]; // epoch ms when each side may send again
  animals: Animal[];
  seq: number;
  startsAt: number | null;
  endsAt: number | null;
  lastAt: number; // the last physics step
  winner: string | null; // null when finished = a draw
  reason: Reason | null;
};

export class RuleError extends Error {}

// Small animals come most often, so a big one is a choice worth waiting for.
export function draw(rand = Math.random): Weight {
  const r = rand();
  return r < 0.45 ? 1 : r < 0.8 ? 2 : 3;
}

export const lobbyState = (v = 0): HornState => ({
  v,
  phase: "lobby",
  lobby: [],
  players: [],
  score: [0, 0],
  hands: [[], []],
  next: [1, 1],
  readyAt: [0, 0],
  animals: [],
  seq: 0,
  startsAt: null,
  endsAt: null,
  lastAt: 0,
  winner: null,
  reason: null,
});

export function startMatch(prev: HornState, players: [Player, Player], now: number, rand = Math.random): HornState {
  const hand = () => Array.from({ length: HAND }, () => draw(rand));
  const startsAt = now + COUNTDOWN_MS;
  return {
    ...lobbyState(prev.v + 1),
    phase: "countdown",
    players,
    hands: [hand(), hand()],
    next: [draw(rand), draw(rand)],
    readyAt: [startsAt, startsAt],
    startsAt,
    endsAt: startsAt + MATCH_MS,
    lastAt: startsAt,
  };
}

export const sideOf = (s: HornState, userId: string): Side | null => {
  const i = s.players.findIndex((p) => p.userId === userId);
  return i === 0 || i === 1 ? i : null;
};

// Sends the animal in hand slot `slot` down lane `lane`. It needs a clear spot at the player's own gate.
export function send(s: HornState, userId: string, slot: number, lane: number, now: number, rand = Math.random): HornState {
  if (s.phase !== "playing") throw new RuleError("The match isn't running");
  const side = sideOf(s, userId);
  if (side === null) throw new RuleError("You're not playing in this match");
  if (!Number.isInteger(slot) || slot < 0 || slot >= HAND) throw new RuleError("Pick an animal");
  if (!Number.isInteger(lane) || lane < 0 || lane >= LANES) throw new RuleError("Pick a lane");
  if (now < s.readyAt[side]) throw new RuleError("Wait a moment");
  const w = s.hands[side][slot]!;
  const x = side === 0 ? half(w) : LEN - half(w);
  // Anything (either side) within two bodies of this gate blocks the spawn.
  const crowded = s.animals.some((a) => a.lane === lane && (side === 0 ? a.x - half(a.w) < 2 * half(w) : a.x + half(a.w) > LEN - 2 * half(w)));
  if (crowded) throw new RuleError("That lane is crowded at your gate");
  const hands: HornState["hands"] = [[...s.hands[0]], [...s.hands[1]]];
  hands[side][slot] = s.next[side];
  const next: HornState["next"] = [...s.next];
  next[side] = draw(rand);
  const readyAt: HornState["readyAt"] = [...s.readyAt];
  readyAt[side] = now + COOLDOWN_MS;
  return { ...s, v: s.v + 1, hands, next, readyAt, seq: s.seq + 1, animals: [...s.animals, { id: s.seq + 1, side, w, lane, x }] };
}

// One lane's physics for dt seconds. Mutates the animals; returns the points scored and which animals left the field.
function lane(animals: Animal[], dt: number): { scored: [number, number]; gone: Set<number> } {
  const a = animals.filter((x) => x.side === 0).sort((p, q) => q.x - p.x); // side 0, front (highest x) first
  const b = animals.filter((x) => x.side === 1).sort((p, q) => p.x - q.x); // side 1, front (lowest x) first
  const step = SPEED * dt;

  // 1. Free walking: each animal moves forward but stops against whatever is in front of it.
  for (let i = 0; i < a.length; i++) {
    const m = a[i]!;
    const limit = i > 0 ? a[i - 1]!.x - half(a[i - 1]!.w) - half(m.w) : b[0] ? b[0].x - half(b[0].w) - half(m.w) : Infinity;
    m.x = Math.min(m.x + step, limit);
  }
  for (let i = 0; i < b.length; i++) {
    const m = b[i]!;
    const limit = i > 0 ? b[i - 1]!.x + half(b[i - 1]!.w) + half(m.w) : a[0] ? a[0].x + half(a[0].w) + half(m.w) : -Infinity;
    m.x = Math.max(m.x - step, limit);
  }

  // 2. The fronts touch: the two chains push against each other.
  const touching = (p: Animal, q: Animal) => Math.abs(p.x - q.x) - half(p.w) - half(q.w) <= 0.5;
  if (a[0] && b[0] && touching(a[0], b[0])) {
    const chain = (list: Animal[]) => {
      let n = 1;
      while (n < list.length && touching(list[n - 1]!, list[n]!)) n++;
      return list.slice(0, n);
    };
    const ca = chain(a), cb = chain(b);
    const wa = ca.reduce((s, m) => s + m.w, 0), wb = cb.reduce((s, m) => s + m.w, 0);
    const shift = (SPEED * dt * (wa - wb)) / (wa + wb);
    for (const m of [...ca, ...cb]) m.x += shift;
    // A chain pushed backward shoves whoever walks behind it.
    for (let i = 1; i < a.length; i++) a[i]!.x = Math.min(a[i]!.x, a[i - 1]!.x - half(a[i - 1]!.w) - half(a[i]!.w));
    for (let i = 1; i < b.length; i++) b[i]!.x = Math.max(b[i]!.x, b[i - 1]!.x + half(b[i - 1]!.w) + half(b[i]!.w));
  }

  // 3. Out through the far gate scores; pushed out through your own gate is knocked out.
  const scored: [number, number] = [0, 0];
  const gone = new Set<number>();
  for (const m of a) {
    if (m.x + half(m.w) >= LEN) (scored[0] += m.w), gone.add(m.id);
    else if (m.x < 0) gone.add(m.id);
  }
  for (const m of b) {
    if (m.x - half(m.w) <= 0) (scored[1] += m.w), gone.add(m.id);
    else if (m.x > LEN) gone.add(m.id);
  }
  return { scored, gone };
}

// Advances the clock: the countdown ends, the animals move, and the match ends on points or time.
export function tick(s: HornState, now: number): HornState {
  if (s.phase === "countdown") {
    if (now < s.startsAt!) return s;
    s = { ...s, phase: "playing", lastAt: s.startsAt! };
  }
  if (s.phase !== "playing") return s;
  const dt = Math.min(now - s.lastAt, 250) / 1000; // a stalled server never jumps the animals far
  const animals = s.animals.map((m) => ({ ...m }));
  const score: [number, number] = [...s.score];
  const gone = new Set<number>();
  for (let l = 0; l < LANES; l++) {
    const r = lane(animals.filter((m) => m.lane === l), dt);
    score[0] += r.scored[0];
    score[1] += r.scored[1];
    r.gone.forEach((id) => gone.add(id));
  }
  let next: HornState = { ...s, v: s.v + 1, lastAt: now, animals: animals.filter((m) => !gone.has(m.id)), score };
  const byPoints = score[0] >= TARGET || score[1] >= TARGET;
  if (byPoints || now >= s.endsAt!) next = finish(next, byPoints ? "POINTS" : "TIME");
  return next;
}

function finish(s: HornState, reason: Reason): HornState {
  const [a, b] = s.score;
  return { ...s, phase: "finished", reason, winner: a === b ? null : s.players[a > b ? 0 : 1]!.userId };
}

// A player left (or lost their seat): the other one wins.
export function forfeit(s: HornState, userId: string): HornState {
  if (s.phase !== "playing" && s.phase !== "countdown") return s;
  const side = sideOf(s, userId);
  if (side === null) return s;
  return { ...s, v: s.v + 1, phase: "finished", reason: "LEFT", winner: s.players[1 - side]!.userId };
}

// What phones get 10 times a second: animals as [id, side, weight, lane, x].
export const wire = (s: HornState) => ({
  v: s.v,
  phase: s.phase,
  lobby: s.lobby,
  players: s.players,
  score: s.score,
  hands: s.hands,
  next: s.next,
  readyAt: s.readyAt,
  animals: s.animals.map((m) => [m.id, m.side, m.w, m.lane, Math.round(m.x)]),
  startsAt: s.startsAt,
  endsAt: s.endsAt,
  winner: s.winner,
  reason: s.reason,
});
