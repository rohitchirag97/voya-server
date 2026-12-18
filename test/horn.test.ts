import { describe, expect, test } from "bun:test";
import { charge, COOLDOWN_MS, COUNTDOWN_MS, DAMAGE, forfeit, grade, HP, joinTeam, leaveTeam, lobbyState, MATCH_MS, MAX_READY, RUSH_MS, send, startMatch, tick, UNITS, type HornState } from "../src/lib/horn";
import { COLS, groups, hasMove, newBoard, ROWS, swap, type Board } from "../src/lib/match3";

const who = (id: string) => ({ userId: id, displayName: id.toUpperCase(), avatarUrl: null });
const A = who("a"), B = who("b"), MA = who("ma"), MB = who("mb");
const T0 = 1_000_000;
const KID = 0, RAM = 1, BIG = 2, RUSH = 3, SHIELD = 4; // unit index = tile kind

// Leaders a (Rams) and b (Bulls), one member each.
function lobby(): HornState {
  let s = lobbyState();
  s = joinTeam(s, A, 0, true);
  s = joinTeam(s, B, 1, true);
  s = joinTeam(s, MA, 0, false);
  return joinTeam(s, MB, 1, false);
}
// A running match with every unit ready `n` times on both teams.
function playing(n = MAX_READY): HornState {
  const s = startMatch(lobby(), T0);
  const ready = UNITS.map(() => n);
  return tick({ ...s, teams: [{ ...s.teams[0], ready }, { ...s.teams[1], ready }] }, T0 + COUNTDOWN_MS);
}
// Runs the clock forward in 100 ms steps.
function run(s: HornState, ms: number, from: number) {
  for (let t = from + 100; t <= from + ms; t += 100) s = tick(s, t);
  return s;
}
const t = T0 + COUNTDOWN_MS;

describe("horn clash rules", () => {
  test("countdown, then a lone animal walks across and takes its damage off the other side", () => {
    let s = startMatch(lobby(), T0);
    expect(s.phase).toBe("countdown");
    expect(() => send(s, "a", BIG, 0, T0)).toThrow("isn't running");
    s = playing();
    expect(s.phase).toBe("playing");
    s = send(s, "a", BIG, 2, t);
    expect(s.animals).toHaveLength(1);
    expect(s.teams[0].ready[BIG]).toBe(MAX_READY - 1);
    expect(() => send(s, "a", KID, 3, t + 100)).toThrow("Wait"); // cooldown
    s = run(s, 8000, t);
    expect(s.hp).toEqual([HP, HP - DAMAGE[3]]);
    expect(s.animals).toHaveLength(0);
  });

  test("the heavier side pushes; equal weights stand still", () => {
    let s = playing();
    s = send(send(s, "a", RAM, 0, t), "b", RAM, 0, t);
    s = run(s, 6000, t);
    const at = s.animals.map((m) => Math.round(m.x));
    s = run(s, 3000, t + 6000);
    expect(s.animals.map((m) => Math.round(m.x))).toEqual(at); // locked together, nobody moves
    expect(s.hp).toEqual([HP, HP]);
    s = playing();
    s = send(send(s, "a", BIG, 0, t), "b", KID, 0, t);
    s = run(s, 20_000, t);
    expect(s.hp).toEqual([HP, HP - DAMAGE[3]]);
  });

  test("animals behind join the push: three Kids beat a lone Ram", () => {
    let s = playing();
    s = send(s, "b", RAM, 1, t);
    s = send(s, "a", KID, 1, t);
    s = run(s, COOLDOWN_MS, t);
    s = send(s, "a", KID, 1, t + COOLDOWN_MS);
    s = run(s, COOLDOWN_MS, t + COOLDOWN_MS);
    s = send(s, "a", KID, 1, t + 2 * COOLDOWN_MS);
    s = run(s, 30_000, t + 2 * COOLDOWN_MS);
    expect(s.hp[1]).toBeLessThan(HP);
    expect(s.hp[0]).toBe(HP);
  });

  test("a crowded gate refuses the send", () => {
    let s = playing();
    s = send(s, "a", KID, 4, t);
    expect(() => send(s, "a", KID, 4, t + COOLDOWN_MS)).toThrow("crowded");
  });

  test("Shield stops damage for a while; Rush makes the team walk faster", () => {
    let s = send(playing(), "a", BIG, 2, t);
    s = run(s, 3000, t);
    s = send(s, "b", SHIELD, 0, t + 3000);
    expect(s.teams[1].ready[SHIELD]).toBe(MAX_READY - 1);
    s = run(s, 5000, t + 3000); // the Big Ram gets through while the shield is up
    expect(s.animals).toHaveLength(0);
    expect(s.hp[1]).toBe(HP);

    let slow = send(playing(), "a", KID, 0, t);
    let fast = send(send(playing(), "a", RUSH, 0, t), "a", KID, 0, t + COOLDOWN_MS);
    slow = run(slow, 2000, t);
    fast = run(fast, 2000 + COOLDOWN_MS, t);
    expect(fast.animals[0]!.x).toBeGreaterThan(slow.animals[0]!.x * 1.5);
    expect(RUSH_MS).toBeGreaterThan(2000);
  });

  test("ends when health runs out, on time (more health wins, equal is a draw), or when a leader leaves", () => {
    let s = playing();
    s = tick({ ...s, hp: [40, 0] }, t + 100);
    expect(s).toMatchObject({ phase: "finished", winner: 0, reason: "KO" });
    expect(grade(s, 0)).toBe("S");
    expect(grade(s, 1)).toBe("D");

    s = tick({ ...playing(), hp: [30, 70] }, t + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: 1, reason: "TIME" });
    s = tick({ ...playing(), hp: [50, 50] }, t + MATCH_MS);
    expect(s).toMatchObject({ phase: "finished", winner: null, reason: "TIME" });

    expect(forfeit(playing(), "ma").phase).toBe("playing"); // a member leaving doesn't end it
    s = forfeit(playing(), "a");
    expect(s).toMatchObject({ phase: "finished", winner: 1, reason: "LEFT" });
    expect(() => send(s, "c", KID, 0, t)).toThrow();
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

  test("members' tiles charge units; only leaders spend them; a full unit drops the rest", () => {
    let s = playing(0);
    expect(() => send(s, "a", KID, 0, t)).toThrow("isn't charged");
    expect(() => send(s, "ma", KID, 0, t)).toThrow("Only a team's leader");
    s = charge(s, "ma", [UNITS[0].cost + 2, 5, 0, 0, 0], 300);
    expect(s.teams[0].ready).toEqual([1, 0, 0, 0, 0]);
    expect(s.teams[0].charge).toEqual([2, 5, 0, 0, 0]);
    expect(s.teams[1].ready).toEqual([0, 0, 0, 0, 0]);
    expect(s.points.ma).toBe(300);
    expect(charge(s, "a", [50, 0, 0, 0, 0], 1)).toBe(s); // leaders don't play the board
    s = send(s, "a", KID, 2, t);
    expect(s.teams[0].ready[KID]).toBe(0);
    s = charge(s, "ma", [UNITS[0].cost * 10, 0, 0, 0, 0], 0);
    expect(s.teams[0].ready[KID]).toBe(MAX_READY);
    expect(s.teams[0].charge[KID]).toBe(0);
  });
});

describe("horn clash match-3", () => {
  // Rows written top to bottom; kinds as digits.
  const board = (...rows: (string | number[])[]): Board => rows.flatMap((r) => (typeof r === "string" ? r.split("").map(Number) : r));
  const plain = ["0123401", "2340123", "4012340", "1234012", "3401234", "0123401"]; // no lines, 7x6
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647; // repeatable, like real dealing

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
  });

  test("a swap must make a line; it clears, things fall, and the tiles are counted by kind", () => {
    const b = board(...plain);
    expect(() => swap(b, 0, 1)).toThrow("No match");
    expect(() => swap(b, 0, 2)).toThrow("next to each other");
    expect(() => swap(b, 6, 7)).toThrow("next to each other"); // end of one row to the start of the next
    // Row 3 is 1 1 3 4 0 1 2: swapping its 3 with the 1 above it makes 1 1 1.
    const ready = board("0123401", "2340123", "4012340", "1134012", "3401234", "0123401");
    const r = swap(ready, 3 * COLS + 2, 2 * COLS + 2, rand);
    expect(r.steps[0]!.cleared).toEqual([21, 22, 23]);
    expect(r.tiles[1]).toBeGreaterThanOrEqual(3);
    expect(r.points).toBeGreaterThanOrEqual(60);
    expect(r.board).toHaveLength(ROWS * COLS);
    expect(groups(r.board)).toEqual([]); // cascades all cleared
  });

  test("4 in a row leaves a row tile; matching a special clears its whole row", () => {
    // Row 3 is 1 1 3 1: the 3 swapped with the 1 above it makes four 1s; the special stays where the swap landed.
    const four = board("0123401", "2340123", "4012340", "1131012", "3401234", "0123401");
    expect(groups(four)).toEqual([]);
    const r = swap(four, 3 * COLS + 2, 2 * COLS + 2, rand);
    expect(r.steps[0]!.made).toEqual([{ i: 23, v: 11 }]);
    expect(r.steps[0]!.cleared).toEqual([21, 22, 24]);

    // Row 3 starts with a row special (11): lining it up with two 1s clears all 7 cells of row 3.
    const armed = board("0123401", "2340123", "4012340", [11, 1, 3, 4, 0, 1, 2], "3401234", "0123401");
    expect(groups(armed)).toEqual([]);
    const s = swap(armed, 3 * COLS + 2, 2 * COLS + 2, rand);
    expect(s.steps[0]!.blasts).toEqual([21]);
    expect(s.steps[0]!.cleared).toEqual([21, 22, 23, 24, 25, 26, 27]);
  });
});
