import { describe, expect, test } from "bun:test";
import { COOLDOWN_MS, COUNTDOWN_MS, forfeit, lobbyState, MATCH_MS, send, startMatch, tick, type HornState, type Weight } from "../src/lib/horn";

const A = { userId: "a", displayName: "A", avatarUrl: null };
const B = { userId: "b", displayName: "B", avatarUrl: null };
const T0 = 1_000_000;

// A running match with chosen hands (every draw gives `w`).
function playing(handA: Weight[], handB: Weight[], w: Weight = 1): HornState {
  const s = startMatch(lobbyState(), [A, B], T0, () => (w === 1 ? 0 : w === 2 ? 0.5 : 0.9));
  return tick({ ...s, hands: [handA, handB] }, T0 + COUNTDOWN_MS);
}
// Runs the clock forward in 100 ms steps.
function run(s: HornState, ms: number, from: number) {
  for (let t = from + 100; t <= from + ms; t += 100) s = tick(s, t);
  return s;
}

describe("horn clash rules", () => {
  test("countdown, then a lone animal walks across and scores its weight", () => {
    let s = startMatch(lobbyState(), [A, B], T0);
    expect(s.phase).toBe("countdown");
    expect(() => send(s, "a", 0, 0, T0)).toThrow("isn't running");
    s = playing([3, 1, 1], [1, 1, 1]);
    expect(s.phase).toBe("playing");
    const t = T0 + COUNTDOWN_MS;
    s = send(s, "a", 0, 2, t);
    expect(s.animals).toHaveLength(1);
    expect(() => send(s, "a", 1, 3, t + 100)).toThrow("Wait"); // cooldown
    s = run(s, 8000, t);
    expect(s.score).toEqual([3, 0]);
    expect(s.animals).toHaveLength(0);
  });

  test("the heavier side pushes; equal weights stand still", () => {
    const t = T0 + COUNTDOWN_MS;
    // Equal: a 2 against a 2 meet in the middle and stay there.
    let s = playing([2, 2, 2], [2, 2, 2]);
    s = send(send(s, "a", 0, 0, t), "b", 0, 0, t);
    s = run(s, 6000, t);
    const at = s.animals.map((m) => Math.round(m.x));
    s = run(s, 3000, t + 6000);
    expect(s.animals.map((m) => Math.round(m.x))).toEqual(at); // locked together, nobody moves
    expect(s.score).toEqual([0, 0]);
    // Heavier: a 3 against a 1 pushes it back out of its own gate and then scores.
    s = playing([3, 3, 3], [1, 1, 1]);
    s = send(send(s, "a", 0, 0, t), "b", 0, 0, t);
    s = run(s, 20_000, t);
    expect(s.score).toEqual([3, 0]);
  });

  test("animals behind join the push: three 1s beat a lone 2", () => {
    const t = T0 + COUNTDOWN_MS;
    let s = playing([1, 1, 1], [2, 2, 2], 1);
    s = send(s, "b", 0, 1, t);
    s = send(s, "a", 0, 1, t);
    s = run(s, COOLDOWN_MS, t);
    s = send(s, "a", 1, 1, t + COOLDOWN_MS);
    s = run(s, COOLDOWN_MS, t + COOLDOWN_MS);
    s = send(s, "a", 2, 1, t + 2 * COOLDOWN_MS);
    s = run(s, 30_000, t + 2 * COOLDOWN_MS);
    expect(s.score[0]).toBeGreaterThan(0);
    expect(s.score[1]).toBe(0);
  });

  test("a crowded gate refuses the send", () => {
    const t = T0 + COUNTDOWN_MS;
    let s = playing([1, 1, 1], [1, 1, 1]);
    s = send(s, "a", 0, 4, t);
    expect(() => send(s, "a", 1, 4, t + COOLDOWN_MS)).toThrow("crowded");
  });

  test("ends at 25 points, on time (higher score wins, equal is a draw), or when a player leaves", () => {
    let s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [25, 3] }, T0 + COUNTDOWN_MS + 100);
    expect(s).toMatchObject({ phase: "finished", winner: "a", reason: "POINTS" });

    s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [4, 7] }, T0 + COUNTDOWN_MS + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: "b", reason: "TIME" });
    s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [5, 5] }, T0 + COUNTDOWN_MS + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: null, reason: "TIME" });

    s = forfeit(playing([1, 1, 1], [1, 1, 1]), "a");
    expect(s).toMatchObject({ phase: "finished", winner: "b", reason: "LEFT" });
    expect(() => send(s, "c", 0, 0, T0 + COUNTDOWN_MS)).toThrow();
  });
});
