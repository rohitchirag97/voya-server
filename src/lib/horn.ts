// Horn Clash: a free team lane-push game, rams vs bulls. Pure rules and physics; services/hornClash.ts runs matches.
//
// Each team has a leader (on a seat) and up to 4 members. Members play match-3 (lib/match3.ts): every line they clear
// puts an animal in their leader's queue, and only the leader sends animals down the lanes. The team that makes bigger
// animals and sends them well pushes more through and wins.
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
export const COOLDOWN_MS = 1000;
export const TARGET = 40;
export const MATCH_MS = 180_000;
export const COUNTDOWN_MS = 3000;
export const QUEUE_MAX = 8; // animals waiting for the leader; more made while it's full are lost
export const MEMBERS = 4;
export const SIZE = [0, 100, 125, 150] as const; // body length by weight (the page draws them this size)
const half = (w: Weight) => SIZE[w] / 2;

export type Weight = 1 | 2 | 3;
export type Side = 0 | 1;
export type Animal = { id: number; side: Side; w: Weight; lane: number; x: number };
export type Player = { userId: string; displayName: string | null; avatarUrl: string | null };
export type Reason = "POINTS" | "TIME" | "LEFT";
export type Team = { leader: Player | null; members: Player[]; queue: Weight[] };
export type HornState = {
  v: number;
  phase: "lobby" | "countdown" | "playing" | "finished";
  teams: [Team, Team]; // [0] the Rams (side 0), [1] the Bulls (side 1)
  score: [number, number];
  made: Record<string, number>; // animals each member made this match
  readyAt: [number, number]; // epoch ms when each leader may send again
  animals: Animal[];
  seq: number;
  startsAt: number | null;
  endsAt: number | null;
  lastAt: number; // the last physics step
  winner: Side | null; // null when finished = a draw
  reason: Reason | null;
};

export class RuleError extends Error {}

const emptyTeam = (): Team => ({ leader: null, members: [], queue: [] });

// teams: carried over from the last match (the same people can go again), with empty queues.
export const lobbyState = (v = 0, teams?: [Team, Team]): HornState => ({
  v,
  phase: "lobby",
  teams: teams ? [{ ...teams[0], queue: [] }, { ...teams[1], queue: [] }] : [emptyTeam(), emptyTeam()],
  score: [0, 0],
  made: {},
  readyAt: [0, 0],
  animals: [],
  seq: 0,
  startsAt: null,
  endsAt: null,
  lastAt: 0,
  winner: null,
  reason: null,
});

// Where someone is: a team's leader or member, or neither.
export function roleOf(s: HornState, userId: string): { side: Side; leader: boolean } | null {
  for (const side of [0, 1] as const) {
    const t = s.teams[side];
    if (t.leader?.userId === userId) return { side, leader: true };
    if (t.members.some((m) => m.userId === userId)) return { side, leader: false };
  }
  return null;
}

// Before a match: take a team's leader spot or a member spot (moving from wherever they were).
export function joinTeam(s: HornState, p: Player, side: Side, leader: boolean): HornState {
  if (s.phase !== "lobby") throw new RuleError("A match is being played. Join the next one.");
  const teams = leaveTeams(s.teams, p.userId);
  const t = teams[side];
  if (leader && t.leader) throw new RuleError("This team already has a leader");
  if (!leader && t.members.length >= MEMBERS) throw new RuleError(`This team already has ${MEMBERS} members`);
  teams[side] = leader ? { ...t, leader: p } : { ...t, members: [...t.members, p] };
  return { ...s, v: s.v + 1, teams };
}
function leaveTeams(teams: [Team, Team], userId: string): [Team, Team] {
  const out = (t: Team): Team => ({ ...t, leader: t.leader?.userId === userId ? null : t.leader, members: t.members.filter((m) => m.userId !== userId) });
  return [out(teams[0]), out(teams[1])];
}
// Out of the lobby, or a member gone mid-match (the team plays on). A leader gone mid-match: see forfeit.
export const leaveTeam = (s: HornState, userId: string): HornState => ({ ...s, v: s.v + 1, teams: leaveTeams(s.teams, userId) });

// Both teams need their leader and at least one member.
export function startMatch(prev: HornState, now: number): HornState {
  if (prev.phase !== "lobby") throw new RuleError("Open a new lobby first");
  if (prev.teams.some((t) => !t.leader || !t.members.length)) throw new RuleError("Each team needs a leader and at least one member");
  const startsAt = now + COUNTDOWN_MS;
  return {
    ...lobbyState(prev.v + 1, prev.teams),
    phase: "countdown",
    readyAt: [startsAt, startsAt],
    startsAt,
    endsAt: startsAt + MATCH_MS,
    lastAt: startsAt,
  };
}

// A member's cleared lines: the animals go to the end of their leader's queue, as many as fit.
export function give(s: HornState, userId: string, weights: Weight[]): HornState {
  const r = roleOf(s, userId);
  if (s.phase !== "playing" || !r || r.leader) return s;
  const t = s.teams[r.side];
  const queue = [...t.queue, ...weights].slice(0, QUEUE_MAX);
  const teams: [Team, Team] = [...s.teams];
  teams[r.side] = { ...t, queue };
  return { ...s, v: s.v + 1, teams, made: { ...s.made, [userId]: (s.made[userId] ?? 0) + weights.length } };
}

// The leader sends the animal at `slot` in their queue down `lane`. It needs a clear spot at their own gate.
export function send(s: HornState, userId: string, slot: number, lane: number, now: number): HornState {
  if (s.phase !== "playing") throw new RuleError("The match isn't running");
  const r = roleOf(s, userId);
  if (!r?.leader) throw new RuleError("Only a team's leader sends animals");
  const side = r.side, t = s.teams[side];
  if (!Number.isInteger(slot) || slot < 0 || slot >= t.queue.length) throw new RuleError("No animal there yet. Your team makes them!");
  if (!Number.isInteger(lane) || lane < 0 || lane >= LANES) throw new RuleError("Pick a lane");
  if (now < s.readyAt[side]) throw new RuleError("Wait a moment");
  const w = t.queue[slot]!;
  const x = side === 0 ? half(w) : LEN - half(w);
  // Anything (either side) within two bodies of this gate blocks the spawn.
  const crowded = s.animals.some((a) => a.lane === lane && (side === 0 ? a.x - half(a.w) < 2 * half(w) : a.x + half(a.w) > LEN - 2 * half(w)));
  if (crowded) throw new RuleError("That lane is crowded at your gate");
  const teams: [Team, Team] = [...s.teams];
  teams[side] = { ...t, queue: t.queue.filter((_, i) => i !== slot) };
  const readyAt: HornState["readyAt"] = [...s.readyAt];
  readyAt[side] = now + COOLDOWN_MS;
  return { ...s, v: s.v + 1, teams, readyAt, seq: s.seq + 1, animals: [...s.animals, { id: s.seq + 1, side, w, lane, x }] };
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
  return { ...s, phase: "finished", reason, winner: a === b ? null : a > b ? 0 : 1 };
}

// A leader left (or lost their seat): the other team wins. A member leaving only leaves (leaveTeam).
export function forfeit(s: HornState, userId: string): HornState {
  if (s.phase !== "playing" && s.phase !== "countdown") return s;
  const r = roleOf(s, userId);
  if (!r?.leader) return s;
  return { ...s, v: s.v + 1, phase: "finished", reason: "LEFT", winner: r.side === 0 ? 1 : 0 };
}

// What phones get 10 times a second: animals as [id, side, weight, lane, x].
export const wire = (s: HornState) => ({
  v: s.v,
  phase: s.phase,
  teams: s.teams,
  score: s.score,
  made: s.made,
  readyAt: s.readyAt,
  animals: s.animals.map((m) => [m.id, m.side, m.w, m.lane, Math.round(m.x)]),
  startsAt: s.startsAt,
  endsAt: s.endsAt,
  winner: s.winner,
  reason: s.reason,
});
