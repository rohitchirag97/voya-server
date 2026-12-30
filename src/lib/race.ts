// Voya Racers rules, pure: no database, no sockets, no clock (callers pass `now`). The service (services/race.ts) owns
// storage, time and race points. The driving itself is the shared physics (public/games/race/physics.js), which the
// race page also runs to predict your own car.
//
// A race: seated people join (up to 6) in the lobby, an admin or a racer starts it (2 or more), a 3 s countdown, then
// 3 laps. Once the first car finishes the others get GRACE_MS; whoever hasn't finished by then is placed by how far
// they got. A racer who leaves the room or goes quiet (no input for QUIET_MS) is out and placed last.
import { bump, CAR_KEYS, COLORS, distance, DT, gridCar, LAPS, stats, step } from "../../public/games/race/physics.js";

export type Levels = { engine?: number; tyres?: number; brakes?: number; body?: number };
export type Racer = { userId: string; displayName: string | null; avatarUrl: string | null; car: string; color: number; levels: Levels };
export type Car = { x: number; z: number; h: number; v: number; vx: number; vz: number; w: number; s: number; i: number; lap: number };
export type Input = { steer: number; gas: boolean; brake: boolean };
export type Result = { userId: string; displayName: string | null; place: number; timeMs: number | null; finished: boolean; out: boolean; points: number };
export type RaceState = {
  v: number; // bumps on every lobby/phase change
  phase: "lobby" | "countdown" | "racing" | "finished";
  racers: Racer[];
  cars: Car[]; // same order as racers (empty in the lobby)
  finish: (number | null)[]; // race time (ms) each racer crossed the line on the last lap
  out: boolean[];
  startAt: number | null; // when the lights go green (ms epoch)
  endAt: number | null; // the grace deadline, once someone finished
  results: Result[] | null;
};

export const MAX_RACERS = 6;
export const MIN_RACERS = 2;
export const COUNTDOWN_MS = 3000;
export const GRACE_MS = 20_000;
export const MAX_RACE_MS = 240_000; // a stuck race still ends
export const QUIET_MS = 10_000;
export const PLACE_POINTS = [100, 70, 50, 35, 25, 20];

export class RuleError extends Error {}

export const lobby = (v = 0, racers: Racer[] = []): RaceState => ({ v: v + 1, phase: "lobby", racers, cars: [], finish: [], out: [], startAt: null, endAt: null, results: null });

export function join(s: RaceState, r: Racer): RaceState {
  if (s.phase === "countdown" || s.phase === "racing") throw new RuleError("A race is on. Join the next one");
  const base = s.phase === "finished" ? lobby(s.v, s.racers) : s; // the first join after a race opens the next lobby
  const i = base.racers.findIndex((x) => x.userId === r.userId);
  if (i < 0 && base.racers.length >= MAX_RACERS) throw new RuleError(`The race is full (${MAX_RACERS} cars)`);
  // Two cars never share a colour: a taken one becomes the first free colour.
  const taken = new Set(base.racers.filter((x) => x.userId !== r.userId).map((x) => x.color));
  const color = taken.has(r.color) ? COLORS.findIndex((_, c) => !taken.has(c)) : r.color;
  const me = { ...r, color };
  const racers = i < 0 ? [...base.racers, me] : base.racers.map((x, k) => (k === i ? me : x)); // joining again: your new car
  return { ...base, v: base.v + 1, racers };
}

// In the lobby you just leave; during a race your car is out (placed last).
export function leave(s: RaceState, userId: string): RaceState {
  const i = s.racers.findIndex((x) => x.userId === userId);
  if (i < 0) return s;
  if (s.phase === "lobby" || s.phase === "finished") return { ...lobby(s.v, s.racers.filter((x) => x.userId !== userId)) };
  if (s.out[i] || s.finish[i] !== null) return s;
  return { ...s, v: s.v + 1, out: s.out.map((o, k) => o || k === i) };
}

export function start(s: RaceState, now: number): RaceState {
  if (s.phase === "countdown" || s.phase === "racing") throw new RuleError("The race is already on");
  const racers = s.phase === "finished" ? s.racers : s.racers;
  if (racers.length < MIN_RACERS) throw new RuleError(`At least ${MIN_RACERS} racers are needed`);
  // Grid order: random.
  const order = racers.map((r) => ({ r, k: Math.random() })).sort((a, b) => a.k - b.k).map((x) => x.r);
  return {
    v: s.v + 1,
    phase: "countdown",
    racers: order,
    cars: order.map((_, slot) => gridCar(slot)),
    finish: order.map(() => null),
    out: order.map(() => false),
    startAt: now + COUNTDOWN_MS,
    endAt: null,
    results: null,
  };
}

const statsOf = (s: RaceState) => s.racers.map((r) => stats(r.car, r.levels));

// One server step. inputs: each racer's latest buttons. quiet: racers with no input for QUIET_MS (they go out).
// Mutates the cars in place (they're the server's own copy) and returns the new state.
export function tick(s: RaceState, now: number, inputs: Map<string, Input>, quiet: Set<string> = new Set()): RaceState {
  if (s.phase === "countdown") return now >= s.startAt! ? { ...s, v: s.v + 1, phase: "racing" } : s;
  if (s.phase !== "racing") return s;
  let next = s;
  for (const id of quiet) next = leave(next, id);
  const sts = statsOf(next);
  const t = now - next.startAt!;
  const finish = [...next.finish];
  let endAt = next.endAt;
  // Two half-steps with bumps after each, so fast cars can't pass through each other between server steps.
  for (let half = 0; half < 2; half++) {
    next.cars.forEach((car, k) => {
      if (next.out[k]) return void Object.assign(car, { v: 0, vx: 0, vz: 0, w: 0 });
      // Finished cars roll to a stop; racing cars use their buttons.
      const input = finish[k] !== null ? { steer: 0, gas: false, brake: true, park: true } : inputs.get(next.racers[k]!.userId) ?? { steer: 0, gas: false, brake: false };
      step(car, input, sts[k], DT / 2);
      if (finish[k] === null && car.lap >= LAPS) {
        finish[k] = t;
        endAt ??= now + GRACE_MS;
      }
    });
    bump(next.cars.map((c, k) => (next.out[k] ? null : c)), sts);
  }
  const done = next.racers.every((_, k) => finish[k] !== null || next.out[k]);
  const cur = { ...next, finish, endAt };
  return done || (endAt !== null && now >= endAt) || t >= MAX_RACE_MS ? settle(cur) : cur;
}

// Places: finishers by time, then the rest by distance, then those who went out. Points only for finishers; a race of
// 2 pays half (so two friends can't farm). The service applies the daily cap.
export function settle(s: RaceState): RaceState {
  const rows = s.racers.map((r, k) => ({ r, k, t: s.finish[k] ?? null, out: s.out[k]!, d: distance(s.cars[k]!) }));
  rows.sort((a, b) => Number(a.out) - Number(b.out) || (a.t ?? Infinity) - (b.t ?? Infinity) || b.d - a.d);
  const half = s.racers.length <= 2;
  const results = rows.map((x, place) => {
    const finished = x.t !== null && !x.out;
    const pts = finished ? PLACE_POINTS[place]! : 0;
    return { userId: x.r.userId, displayName: x.r.displayName, place: place + 1, timeMs: x.t, finished, out: x.out, points: half ? Math.floor(pts / 2) : pts };
  });
  return { ...s, v: s.v + 1, phase: "finished", results };
}

// What phones get: the race without the levels (they're the racers' own business), cars rounded small.
export function wire(s: RaceState) {
  return {
    v: s.v,
    phase: s.phase,
    racers: s.racers.map(({ levels: _, ...r }) => r),
    cars: s.cars.map((c) => [+c.x.toFixed(2), +c.z.toFixed(2), +c.h.toFixed(3), +c.v.toFixed(2), c.lap, c.i, +c.vx.toFixed(2), +c.vz.toFixed(2), +c.w.toFixed(3), +c.s.toFixed(3)]),
    finish: s.finish,
    out: s.out,
    startAt: s.startAt,
    endAt: s.endAt,
    results: s.results,
  };
}

export const validCar = (k: string) => CAR_KEYS.includes(k);
export const validColor = (c: number) => Number.isInteger(c) && c >= 0 && c < COLORS.length;
