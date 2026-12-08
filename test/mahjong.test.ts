import { describe, expect, test } from "bun:test";
import { capTo, COLS, drawGrid, findWins, LADDER, MAX_WIN, payoutOf, play, ROWS, RTP_TARGET, tumble, UNITS_PER_BET, type Grid } from "../src/lib/mahjong";

// A seeded random source, so the simulation is the same on every run.
function seeded(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
const g = (cols: string[][]) => cols as Grid;

describe("mahjong rules", () => {
  test("ways: same tile from column 1 on, wild stands in; product of counts", () => {
    // red in cols 1–3 (col 2 has red + wild), nothing in col 4: 3 columns, ways 1×2×1.
    const grid = g([
      ["red", "dots2", "dots5", "bamboo3"],
      ["wild", "red", "dots5", "wan3"],
      ["red", "white", "green", "wan8"],
      ["dots5", "white", "green", "wan8"],
      ["bamboo6", "white", "green", "wan8"],
    ]);
    const { wins, burst } = findWins(grid);
    const red = wins.find((w) => w.tile === "red")!;
    expect(red).toEqual({ tile: "red", columns: 3, ways: 2, units: 10 * 2 });
    expect(burst).toContainEqual([1, 0]); // the wild bursts too
    // dots5 in col 1? no (col 1 has dots5 at row 2): dots5 cols 1,2 then col 3 has none -> no win
    expect(wins.some((w) => w.tile === "dots5")).toBe(false);
  });

  test("tumble: burst cells go, the rest fall, new tiles on top", () => {
    const grid = drawGrid(seeded(1));
    const kept = grid[0]!.filter((_, r) => r !== 3 && r !== 1);
    const next = tumble(grid, [[0, 1], [0, 3]], seeded(2));
    expect(next[0]!.slice(2)).toEqual(kept);
    expect(next[1]).toEqual(grid[1]!);
    expect(next.every((c) => c.length === ROWS) && next.length === COLS).toBe(true);
  });

  test("the wild never lands in the first or last column", () => {
    const rand = seeded(7);
    for (let i = 0; i < 20000; i++) {
      const grid = drawGrid(rand);
      expect(grid[0]!.includes("wild") || grid[4]!.includes("wild")).toBe(false);
    }
  });

  test("a spin: ladder on each tumble, capped total, coins rounded down", () => {
    const rand = seeded(3);
    for (let i = 0; i < 5000; i++) {
      const r = play(rand);
      r.steps.forEach((s, k) => expect(s.mult).toBe(LADDER[Math.min(k, LADDER.length - 1)]!));
      expect(r.units).toBeLessThanOrEqual(MAX_WIN * UNITS_PER_BET);
      expect(r.steps.at(-1)!.wins.length === 0 || r.capped).toBe(true);
    }
    expect(payoutOf(100, 7)).toBe(35);
    expect(payoutOf(30, 7)).toBe(10); // 10.5 rounds down
  });

  // The house keeps about 4% over time. 1M seeded spins land within ±1% of the target.
  test("payback is about RTP_TARGET", () => {
    const rand = seeded(42);
    let units = 0;
    const N = 1_000_000;
    for (let i = 0; i < N; i++) units += play(rand).units;
    const rtp = units / UNITS_PER_BET / N;
    expect(rtp).toBeGreaterThan(RTP_TARGET - 0.01);
    expect(rtp).toBeLessThan(RTP_TARGET + 0.01);
  }, 120_000);

  test("capTo cuts a spin down to a lower cap at the step that reached it", () => {
    const step = (units: number) => ({ grid: [], wins: [], burst: [], mult: 1, units });
    const spin = { steps: [step(4000), step(5000), step(30000), step(0)], units: 40000, capped: true };
    expect(capTo(spin, 500)).toEqual({ steps: spin.steps.slice(0, 3), units: 10000, capped: true });
    const small = { steps: [step(100), step(0)], units: 100, capped: false };
    expect(capTo(small, 500)).toBe(small);
  });
});
