// Horn Clash: a free team lane-push game, rams vs bulls. Pure rules and physics; services/hornClash.ts runs matches.
//
// Each team has a leader (on a seat) and up to 4 members. Members play match-3 (lib/match3.ts): every tile they clear
// charges the unit of its kind (UNITS: three animals and two powers). The leader spends charged units: an animal down a
// lane, or a power for the whole team. Each side starts with HP health; an animal that walks out through the other
// side's gate takes DAMAGE off it. Down to 0 loses; on time, more health left wins.
//
// Each lane runs from side 0's gate (x = 0) to side 1's gate (x = LEN). Side 0 walks toward +x and side 1 toward -x.
// Neither side can walk through the other, so a lane always holds side 0's animals first and then side 1's. When the
// two front animals touch, each side's touching line (its "chain") pushes as one. The heavier chain wins, and the
// bigger the weight gap, the faster it pushes. An animal that walks out through the far gate does its damage. One
// pushed back out through its own gate is knocked out and does nothing.

export const LANES = 5;
export const LEN = 1000;
export const SPEED = 130; // units a second when walking freely; the field takes about 7.5 s to cross
export const TICK_MS = 100;
export const COOLDOWN_MS = 1000;
export const HP = 100;
export const DAMAGE = [0, 5, 9, 14] as const; // by weight
export const MATCH_MS = 180_000;
export const COUNTDOWN_MS = 3000;
export const MEMBERS = 4;
// One unit per tile kind (match3 KINDS): tiles cleared of that kind charge it; `cost` tiles make one ready, and up to
// MAX_READY wait (more tiles while it's full are lost: the leader should spend them).
export const UNITS = [
  { name: "Kid", w: 1, cost: 6 },
  { name: "Ram", w: 2, cost: 12 },
  { name: "Big Ram", w: 3, cost: 20 },
  { name: "Rush", w: 0, cost: 18 }, // the team's animals walk RUSH times faster for RUSH_MS
  { name: "Shield", w: 0, cost: 18 }, // the team's gate takes no damage for SHIELD_MS
] as const;
export const MAX_READY = 3;
export const RUSH = 1.8;
export const RUSH_MS = 5000;
export const SHIELD_MS = 6000;
export const SIZE = [0, 100, 125, 150] as const; // body length by weight (the page draws them this size)
const half = (w: Weight) => SIZE[w] / 2;

export type Weight = 1 | 2 | 3;
export type Side = 0 | 1;
export type Animal = { id: number; side: Side; w: Weight; lane: number; x: number };
export type Player = { userId: string; displayName: string | null; avatarUrl: string | null };
export type Reason = "KO" | "TIME" | "LEFT";
export type Team = { leader: Player | null; members: Player[]; charge: number[]; ready: number[] }; // by unit
export type HornState = {
  v: number;
  phase: "lobby" | "countdown" | "playing" | "finished";
  teams: [Team, Team]; // [0] the Rams (side 0), [1] the Bulls (side 1)
  hp: [number, number];
  points: Record<string, number>; // each member's match-3 points this match
  readyAt: [number, number]; // epoch ms when each leader may send again
  rushUntil: [number, number];
  shieldUntil: [number, number];
  animals: Animal[];
  seq: number;
  startsAt: number | null;
  endsAt: number | null;
  lastAt: number; // the last physics step
  winner: Side | null; // null when finished = a draw
  reason: Reason | null;
};

export class RuleError extends Error {}

const zeros = () => UNITS.map(() => 0);
const emptyTeam = (): Team => ({ leader: null, members: [], charge: zeros(), ready: zeros() });

// teams: carried over from the last match (the same people can go again), uncharged.
export const lobbyState = (v = 0, teams?: [Team, Team]): HornState => ({
  v,
  phase: "lobby",
  teams: teams ? [{ ...teams[0], charge: zeros(), ready: zeros() }, { ...teams[1], charge: zeros(), ready: zeros() }] : [emptyTeam(), emptyTeam()],
  hp: [HP, HP],
  points: {},
  readyAt: [0, 0],
  rushUntil: [0, 0],
  shieldUntil: [0, 0],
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

// A member's swap: the cleared tiles (by kind) charge their team's units, and the points are theirs.
export function charge(s: HornState, userId: string, tiles: number[], points: number): HornState {
  const r = roleOf(s, userId);
  if (s.phase !== "playing" || !r || r.leader) return s;
  const t = s.teams[r.side];
  const ch = [...t.charge], ready = [...t.ready];
  UNITS.forEach((u, k) => {
    ch[k]! += tiles[k] ?? 0;
    while (ch[k]! >= u.cost && ready[k]! < MAX_READY) (ch[k]! -= u.cost), ready[k]!++;
    if (ready[k] === MAX_READY) ch[k] = 0; // full: the rest is lost
  });
  const teams: [Team, Team] = [...s.teams];
  teams[r.side] = { ...t, charge: ch, ready };
  return { ...s, v: s.v + 1, teams, points: { ...s.points, [userId]: (s.points[userId] ?? 0) + points } };
}

// The leader spends a ready unit: an animal goes down `lane` (it needs a clear spot at their own gate); a power
// starts at once for the whole team.
export function send(s: HornState, userId: string, unit: number, lane: number, now: number): HornState {
  if (s.phase !== "playing") throw new RuleError("The match isn't running");
  const r = roleOf(s, userId);
  if (!r?.leader) throw new RuleError("Only a team's leader sends animals");
  const side = r.side, t = s.teams[side];
  const u = UNITS[unit];
  if (!Number.isInteger(unit) || !u) throw new RuleError("Pick a unit");
  if (!t.ready[unit]) throw new RuleError(`${u.name} isn't charged yet. Your team charges it!`);
  if (now < s.readyAt[side]) throw new RuleError("Wait a moment");
  const ready = [...t.ready];
  ready[unit]!--;
  const teams: [Team, Team] = [...s.teams];
  teams[side] = { ...t, ready };
  const readyAt: HornState["readyAt"] = [...s.readyAt];
  readyAt[side] = now + COOLDOWN_MS;
  if (!u.w) {
    const key = u.name === "Rush" ? "rushUntil" : "shieldUntil";
    const until: [number, number] = [...s[key]];
    until[side] = now + (u.name === "Rush" ? RUSH_MS : SHIELD_MS);
    return { ...s, v: s.v + 1, teams, readyAt, [key]: until };
  }
  const w = u.w as Weight;
  if (!Number.isInteger(lane) || lane < 0 || lane >= LANES) throw new RuleError("Pick a lane");
  const x = side === 0 ? half(w) : LEN - half(w);
  // Anything (either side) within two bodies of this gate blocks the spawn.
  const crowded = s.animals.some((a) => a.lane === lane && (side === 0 ? a.x - half(a.w) < 2 * half(w) : a.x + half(a.w) > LEN - 2 * half(w)));
  if (crowded) throw new RuleError("That lane is crowded at your gate");
  return { ...s, v: s.v + 1, teams, readyAt, seq: s.seq + 1, animals: [...s.animals, { id: s.seq + 1, side, w, lane, x }] };
}

// One lane's physics for dt seconds (speed: each side's walking speed factor). Mutates the animals; returns the
// damage done to each side and which animals left the field.
function lane(animals: Animal[], dt: number, speed: [number, number]): { hit: [number, number]; gone: Set<number> } {
  const a = animals.filter((x) => x.side === 0).sort((p, q) => q.x - p.x); // side 0, front (highest x) first
  const b = animals.filter((x) => x.side === 1).sort((p, q) => p.x - q.x); // side 1, front (lowest x) first
  const stepA = SPEED * dt * speed[0], stepB = SPEED * dt * speed[1];

  // 1. Free walking: each animal moves forward but stops against whatever is in front of it.
  for (let i = 0; i < a.length; i++) {
    const m = a[i]!;
    const limit = i > 0 ? a[i - 1]!.x - half(a[i - 1]!.w) - half(m.w) : b[0] ? b[0].x - half(b[0].w) - half(m.w) : Infinity;
    m.x = Math.min(m.x + stepA, limit);
  }
  for (let i = 0; i < b.length; i++) {
    const m = b[i]!;
    const limit = i > 0 ? b[i - 1]!.x + half(b[i - 1]!.w) + half(m.w) : a[0] ? a[0].x + half(a[0].w) + half(m.w) : -Infinity;
    m.x = Math.max(m.x - stepB, limit);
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

  // 3. Out through the far gate hurts that side; pushed out through your own gate is knocked out.
  const hit: [number, number] = [0, 0];
  const gone = new Set<number>();
  for (const m of a) {
    if (m.x + half(m.w) >= LEN) (hit[1] += DAMAGE[m.w]), gone.add(m.id);
    else if (m.x < 0) gone.add(m.id);
  }
  for (const m of b) {
    if (m.x - half(m.w) <= 0) (hit[0] += DAMAGE[m.w]), gone.add(m.id);
    else if (m.x > LEN) gone.add(m.id);
  }
  return { hit, gone };
}

// Advances the clock: the countdown ends, the animals move, and the match ends when a side's health runs out or on time.
export function tick(s: HornState, now: number): HornState {
  if (s.phase === "countdown") {
    if (now < s.startsAt!) return s;
    s = { ...s, phase: "playing", lastAt: s.startsAt! };
  }
  if (s.phase !== "playing") return s;
  const dt = Math.min(now - s.lastAt, 250) / 1000; // a stalled server never jumps the animals far
  const animals = s.animals.map((m) => ({ ...m }));
  const hp: [number, number] = [...s.hp];
  const speed: [number, number] = [now < s.rushUntil[0] ? RUSH : 1, now < s.rushUntil[1] ? RUSH : 1];
  const gone = new Set<number>();
  for (let l = 0; l < LANES; l++) {
    const r = lane(animals.filter((m) => m.lane === l), dt, speed);
    for (const side of [0, 1] as const) if (now >= s.shieldUntil[side]) hp[side] = Math.max(0, hp[side] - r.hit[side]);
    r.gone.forEach((id) => gone.add(id));
  }
  let next: HornState = { ...s, v: s.v + 1, lastAt: now, animals: animals.filter((m) => !gone.has(m.id)), hp };
  const ko = hp[0] === 0 || hp[1] === 0;
  if (ko || now >= s.endsAt!) next = finish(next, ko ? "KO" : "TIME");
  return next;
}

function finish(s: HornState, reason: Reason): HornState {
  const [a, b] = s.hp;
  return { ...s, phase: "finished", reason, winner: a === b ? null : a > b ? 0 : 1 };
}

// A leader's grade for the match: damage done, less half the damage taken, plus a bonus for winning.
export function grade(s: HornState, side: Side): string {
  const dealt = HP - s.hp[side === 0 ? 1 : 0], taken = HP - s.hp[side];
  const g = dealt - taken / 2 + (s.winner === side ? 25 : 0);
  return g >= 95 ? "S" : g >= 75 ? "A" : g >= 55 ? "B" : g >= 35 ? "C" : "D";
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
  hp: s.hp,
  points: s.points,
  readyAt: s.readyAt,
  rushUntil: s.rushUntil,
  shieldUntil: s.shieldUntil,
  animals: s.animals.map((m) => [m.id, m.side, m.w, m.lane, Math.round(m.x)]),
  startsAt: s.startsAt,
  endsAt: s.endsAt,
  winner: s.winner,
  reason: s.reason,
  grades: s.phase === "finished" ? [grade(s, 0), grade(s, 1)] : null,
});
