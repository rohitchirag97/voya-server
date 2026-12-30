import { describe, expect, test } from "bun:test";
import { join, leave, lobby, PLACE_POINTS, settle, start, tick, COUNTDOWN_MS, GRACE_MS, type Input, type RaceState, type Racer } from "../src/lib/race";
import { CAR_KEYS, gridCar, LAPS, N, stats, step, track } from "../public/games/race/physics.js";

const who = (id: string, car = "sprinter", levels = {}): Racer => ({ userId: id, displayName: id.toUpperCase(), avatarUrl: null, car, color: 0, levels });
const T0 = 1_000_000;

// A simple driver: steer at a point ahead, brake when the bend ahead is too tight for the speed.
function bot(c: RaceState["cars"][number]): Input {
  const t = track[(c.i + 10) % N]!;
  let d = Math.atan2(t.x! - c.x, t.z! - c.z) - c.h;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  // Brake when the bend ahead is tighter than this speed can take (sideways grip ~14 m/s²).
  const a = track[(c.i + 6) % N]!, b = track[(c.i + 18) % N]!;
  const bend = Math.abs(Math.atan2(a.dx * b.dz - a.dz * b.dx, a.dx * b.dx + a.dz * b.dz));
  const safe = Math.sqrt((14 * 24) / Math.max(bend, 1e-3));
  return { steer: d > 0.03 ? 1 : d < -0.03 ? -1 : 0, gas: true, brake: c.v > safe };
}
// Runs a race with bots (or no input for racers in `idle`) until it finishes.
function drive(s: RaceState, idle = new Set<string>()) {
  let now = s.startAt!;
  s = tick(s, now, new Map());
  while (s.phase === "racing") {
    now += 50;
    const inputs = new Map(s.racers.map((r, k) => [r.userId, idle.has(r.userId) ? { steer: 0, gas: false, brake: true } : bot(s.cars[k]!)] as const));
    s = tick(s, now, inputs);
  }
  return { s, now };
}

describe("voya racers rules", () => {
  test("lobby: join up to 6, joining again changes your car, a race needs 2", () => {
    let s = lobby();
    s = join(s, who("a"));
    expect(() => start(s, T0)).toThrow("At least 2");
    for (const id of ["b", "c", "d", "e", "f"]) s = join(s, who(id));
    expect(() => join(s, who("g"))).toThrow("full");
    s = join(s, who("a", "bolt"));
    expect(s.racers).toHaveLength(6);
    expect(s.racers[0]!.car).toBe("bolt");
    expect(new Set(s.racers.map((r) => r.color)).size).toBe(6); // everyone picked colour 0: each got a different one
    s = leave(s, "f");
    expect(s.racers.map((r) => r.userId)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a race: countdown, 3 laps, places by time, points by place, the slow car gets the grace", () => {
    let s = lobby();
    for (const id of ["a", "b", "c"]) s = join(s, who(id));
    s = start(s, T0);
    expect(s.phase).toBe("countdown");
    expect(() => join(s, who("z"))).toThrow("A race is on");
    expect(tick(s, T0 + COUNTDOWN_MS - 1, new Map()).phase).toBe("countdown");
    // c never drives: placed last by distance, no points.
    const { s: end, now } = drive(s, new Set(["c"]));
    expect(end.phase).toBe("finished");
    const r = end.results!;
    expect(r.map((x) => x.place)).toEqual([1, 2, 3]);
    expect(r.slice(0, 2).every((x) => x.finished && x.timeMs! > 60_000)).toBe(true); // 3 laps take over a minute
    expect(r[2]).toMatchObject({ userId: "c", finished: false, points: 0 });
    expect([r[0]!.points, r[1]!.points]).toEqual([PLACE_POINTS[0]!, PLACE_POINTS[1]!]);
    expect(now - (s.startAt! + Math.max(r[0]!.timeMs!, r[1]!.timeMs!))).toBeLessThanOrEqual(GRACE_MS + 50);
    const k = (id: string) => end.racers.findIndex((x) => x.userId === id); // grid order is random
    expect(r.slice(0, 2).every((x) => end.finish[k(x.userId)] !== null && end.cars[k(x.userId)]!.lap >= LAPS)).toBe(true);
  });

  test("2 racers pay half; a racer who leaves mid-race is out and last; quiet racers go out", () => {
    let s = lobby();
    for (const id of ["a", "b"]) s = join(s, who(id));
    const r2 = drive(start(s, T0)).s.results!;
    expect(r2.map((x) => x.points)).toEqual([PLACE_POINTS[0]! / 2, PLACE_POINTS[1]! / 2]);

    let t = lobby();
    for (const id of ["a", "b", "c"]) t = join(t, who(id));
    t = tick(start(t, T0), T0 + COUNTDOWN_MS, new Map());
    t = leave(t, "a");
    t = tick(t, T0 + COUNTDOWN_MS + 50, new Map(), new Set(["b"]));
    expect(t.out).toEqual(t.racers.map((r) => r.userId !== "c"));
    const res = drive(t).s.results!;
    expect(res[0]).toMatchObject({ userId: "c", place: 1, finished: true });
    expect(res.slice(1).every((x) => x.out && x.points === 0)).toBe(true);
  });

  test("the garage's cap: a fully upgraded car laps at most ~10% faster than a new Sprinter", () => {
    const lapTime = (car: string, levels: object) => {
      let s = lobby();
      s = join(s, who("a", car, levels));
      s = join(s, who("b", car, levels));
      return drive(start(s, T0), new Set(["b"])).s.results![0]!.timeMs!; // b stays parked: no bumps, just the car
    };
    const base = lapTime("sprinter", {});
    const max = { engine: 5, tyres: 5, brakes: 5, body: 5 };
    for (const car of CAR_KEYS) expect(base / lapTime(car, max)).toBeLessThan(1.1);
    expect(stats("phantom", max).top).toBeGreaterThan(stats("sprinter").top);
  });

  test("the accelerator: no gas stays put, gas speeds up, letting go coasts to a stop, brake beats gas", () => {
    const car = gridCar(0), st = stats("sprinter");
    const run = (input: Partial<Input>, n: number) => { for (let k = 0; k < n; k++) step(car, { steer: 0, gas: false, brake: false, ...input }, st); return car.v; };
    expect(run({}, 40)).toBe(0);
    const fast = run({ gas: true }, 40);
    expect(fast).toBeGreaterThan(12);
    const off = run({}, 20);
    expect(off).toBeLessThan(fast - 2);
    expect(off).toBeGreaterThan(5);
    expect(run({ gas: true, brake: true }, 10)).toBeLessThan(off - 5);
    Object.assign(car, gridCar(0));
    expect(run({ brake: true }, 20)).toBeLessThan(-1); // held at a stop: reverse
    expect(run({}, 60)).toBe(0);
  });

  test("settle with nobody finished: placed by distance, no points", () => {
    let s = lobby();
    for (const id of ["a", "b", "c"]) s = join(s, who(id));
    s = tick(start(s, T0), T0 + COUNTDOWN_MS, new Map());
    const bk = s.racers.findIndex((r) => r.userId === "b"); // grid order is random
    Object.assign(s.cars[bk]!, { lap: 0, i: 100 }); // b got furthest
    const r = settle(s).results!;
    expect(r[0]!.userId).toBe("b");
    expect(r.every((x) => x.points === 0 && !x.finished)).toBe(true);
  });
});
