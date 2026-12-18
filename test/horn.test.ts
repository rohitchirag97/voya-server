import { describe, expect, test } from "bun:test";
import { COOLDOWN_MS, COUNTDOWN_MS, forfeit, give, joinTeam, leaveTeam, lobbyState, MATCH_MS, QUEUE_MAX, send, startMatch, tick, type HornState, type Weight } from "../src/lib/horn";
import { COLS, groups, hasMove, newBoard, ROWS, swap, weightOf, type Board } from "../src/lib/match3";

const who = (id: string) => ({ userId: id, displayName: id.toUpperCase(), avatarUrl: null });
const A = who("a"), B = who("b"), MA = who("ma"), MB = who("mb");
const T0 = 1_000_000;

// Leaders a (Rams) and b (Bulls), one member each.
function lobby(): HornState {
  let s = lobbyState();
  s = joinTeam(s, A, 0, true);
  s = joinTeam(s, B, 1, true);
  s = joinTeam(s, MA, 0, false);
  return joinTeam(s, MB, 1, false);
}
// A running match with chosen leader queues.
function playing(qa: Weight[], qb: Weight[]): HornState {
  const s = startMatch(lobby(), T0);
  return tick({ ...s, teams: [{ ...s.teams[0], queue: qa }, { ...s.teams[1], queue: qb }] }, T0 + COUNTDOWN_MS);
}
// Runs the clock forward in 100 ms steps.
function run(s: HornState, ms: number, from: number) {
  for (let t = from + 100; t <= from + ms; t += 100) s = tick(s, t);
  return s;
}

describe("horn clash rules", () => {
  test("countdown, then a lone animal walks across and scores its weight", () => {
    let s = startMatch(lobby(), T0);
    expect(s.phase).toBe("countdown");
    expect(() => send(s, "a", 0, 0, T0)).toThrow("isn't running");
    s = playing([3, 1, 1], [1, 1, 1]);
    expect(s.phase).toBe("playing");
    const t = T0 + COUNTDOWN_MS;
    s = send(s, "a", 0, 2, t);
    expect(s.animals).toHaveLength(1);
    expect(() => send(s, "a", 0, 3, t + 100)).toThrow("Wait"); // cooldown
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
    let s = playing([1, 1, 1], [2, 2, 2]);
    s = send(s, "b", 0, 1, t);
    s = send(s, "a", 0, 1, t);
    s = run(s, COOLDOWN_MS, t);
    s = send(s, "a", 0, 1, t + COOLDOWN_MS);
    s = run(s, COOLDOWN_MS, t + COOLDOWN_MS);
    s = send(s, "a", 0, 1, t + 2 * COOLDOWN_MS);
    s = run(s, 30_000, t + 2 * COOLDOWN_MS);
    expect(s.score[0]).toBeGreaterThan(0);
    expect(s.score[1]).toBe(0);
  });

  test("a crowded gate refuses the send", () => {
    const t = T0 + COUNTDOWN_MS;
    let s = playing([1, 1, 1], [1, 1, 1]);
    s = send(s, "a", 0, 4, t);
    expect(() => send(s, "a", 0, 4, t + COOLDOWN_MS)).toThrow("crowded");
  });

  test("ends at the target, on time (higher score wins, equal is a draw), or when a leader leaves", () => {
    let s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [40, 3] }, T0 + COUNTDOWN_MS + 100);
    expect(s).toMatchObject({ phase: "finished", winner: 0, reason: "POINTS" });

    s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [4, 7] }, T0 + COUNTDOWN_MS + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: 1, reason: "TIME" });
    s = playing([1, 1, 1], [1, 1, 1]);
    s = tick({ ...s, score: [5, 5] }, T0 + COUNTDOWN_MS + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: null, reason: "TIME" });

    expect(forfeit(playing([1], [1]), "ma").phase).toBe("playing"); // a member leaving doesn't end it
    s = forfeit(playing([1, 1, 1], [1, 1, 1]), "a");
    expect(s).toMatchObject({ phase: "finished", winner: 1, reason: "LEFT" });
    expect(() => send(s, "c", 0, 0, T0 + COUNTDOWN_MS)).toThrow();
  });

  test("teams: one leader each, up to 4 members, both sides need a leader and a member to start", () => {
    let s = joinTeam(lobbyState(), A, 0, true);
    expect(() => joinTeam(s, B, 0, true)).toThrow("already has a leader");
    s = joinTeam(s, B, 1, true);
    expect(() => startMatch(s, T0)).toThrow("at least one member");
    for (const id of ["m1", "m2", "m3", "m4"]) s = joinTeam(s, who(id), 0, false);
    expect(() => joinTeam(s, who("m5"), 0, false)).toThrow("4 members");
    s = joinTeam(s, who("m4"), 1, false); // switching team moves them
    expect(s.teams[0].members.map((m) => m.userId)).toEqual(["m1", "m2", "m3"]);
    expect(s.teams[1].members.map((m) => m.userId)).toEqual(["m4"]);
    s = leaveTeam(s, "m1");
    expect(s.teams[0].members).toHaveLength(2);
    expect(startMatch(s, T0).phase).toBe("countdown");
  });

  test("members fill their leader's queue; only leaders send; a full queue drops the rest", () => {
    const t = T0 + COUNTDOWN_MS;
    let s = playing([], []);
    expect(() => send(s, "a", 0, 0, t)).toThrow("No animal there yet");
    expect(() => send(s, "ma", 0, 0, t)).toThrow("Only a team's leader");
    s = give(s, "ma", [1, 3]);
    expect(s.teams[0].queue).toEqual([1, 3]);
    expect(s.teams[1].queue).toEqual([]);
    expect(give(s, "a", [2])).toBe(s); // leaders don't make animals
    s = send(s, "a", 1, 2, t); // the big one first
    expect(s.teams[0].queue).toEqual([1]);
    expect(s.animals[0]).toMatchObject({ side: 0, w: 3, lane: 2 });
    s = give(s, "ma", Array(20).fill(1));
    expect(s.teams[0].queue).toHaveLength(QUEUE_MAX);
    expect(s.made.ma).toBe(22);
  });
});

describe("horn clash match-3", () => {
  // Rows written top to bottom; kinds as digits.
  const board = (...rows: string[]): Board => rows.join("").split("").map(Number);
  const plain = ["0123401", "2340123", "4012340", "1234012", "3401234", "0123401"]; // no lines, 7x6

  test("fresh boards have no lines and a move; groups join crossing lines", () => {
    for (let i = 0; i < 20; i++) {
      const b = newBoard();
      expect(b).toHaveLength(ROWS * COLS);
      expect(groups(b)).toEqual([]);
      expect(hasMove(b)).toBe(true);
    }
    // An L of 0s: a row of 3 and a column of 3 sharing a corner = one group of 5.
    const b = board("0001234", "0234123", "0341234", "1234012", "3401234", "4123401");
    expect(groups(b).map((g) => g.length)).toEqual([5]);
    expect([3, 4, 5, 7].map(weightOf)).toEqual([1, 2, 3, 3]);
  });

  test("a swap must make a line; it clears, things fall, and each group is an animal", () => {
    const b = board(...plain);
    expect(() => swap(b, 0, 1)).toThrow("No match");
    expect(() => swap(b, 0, 2)).toThrow("next to each other");
    expect(() => swap(b, 6, 7)).toThrow("next to each other"); // end of one row to the start of the next
    // Row 3 is 1 1 3 4 0 1 2: swapping its 3 with the 1 above it makes 1 1 1.
    const ready = board("0123401", "2340123", "4012340", "1134012", "3401234", "0123401");
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647); // repeatable, like real dealing
    const r = swap(ready, 3 * COLS + 2, 2 * COLS + 2, rand);
    expect(r.made[0]).toBe(1);
    expect(r.steps[0]!.cleared).toEqual([21, 22, 23]);
    expect(r.board).toHaveLength(ROWS * COLS);
    expect(groups(r.board)).toEqual([]); // cascades all cleared
  });
});
