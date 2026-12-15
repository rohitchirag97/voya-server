import { describe, expect, test } from "bun:test";
import { ladder, LEVELS, mult100, payoutOf, RTP, stepSafe, survive, type Level } from "../src/lib/goat";

function seeded(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
const LV = Object.keys(LEVELS) as Level[];

describe("goat dash odds", () => {
  test("every lane pays more than the bet and returns at most 90%", () => {
    for (const lv of LV) {
      let reach = 1;
      ladder(lv).forEach((m, i) => {
        reach *= survive(lv, i + 1) / 1e6;
        expect(m).toBeGreaterThan(100);
        const ret = (reach * m) / 100;
        expect(ret).toBeLessThanOrEqual(RTP + 1e-6);
        expect(ret).toBeGreaterThan(RTP - 0.01); // flooring costs under a point
      });
    }
    expect(ladder("EASY").slice(0, 3)).toEqual([105, 122, 142]);
    for (const lv of LV) expect(survive(lv, 2)).toBe(857_143); // hit 1 jump in 7
    expect(mult100("EASY", 24)).toBe(3638); // ~36x
  });

  test("a simulation with random cash-out lanes pays back about 90% on every level", () => {
    const rand = seeded(7);
    for (const lv of LV) {
      let bet = 0, paid = 0;
      for (let i = 0; i < 200_000; i++) {
        const target = 1 + rand(Math.min(8, LEVELS[lv].lanes)); // players mostly stop early: the rare top lanes would swamp the mean
        bet += 100;
        let lane = 0;
        while (lane < target && stepSafe(lv, lane + 1, rand)) lane++;
        if (lane === target) paid += payoutOf(100, mult100(lv, lane));
      }
      expect(paid / bet).toBeGreaterThan(0.885);
      expect(paid / bet).toBeLessThan(0.905);
    }
  });
});
