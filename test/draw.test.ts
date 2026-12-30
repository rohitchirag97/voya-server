import { describe, expect, test } from "bun:test";
import { CATEGORIES, CHOOSE_MS, choices, choose, DRAWER_POINTS, drawerOf, endTurn, guess, lobbyState, MAX_POINTS, PAUSE_MS, publicView, removePlayer, ROUNDS, spoils, startGame, TURN_MS, WORDS } from "../src/lib/draw";

// Pure rules: no server, no database.
const people = ["a", "b", "c"].map((userId) => ({ userId, displayName: userId.toUpperCase(), avatarUrl: null }));
const T0 = 1_000_000;
const opened = () => startGame(lobbyState(), people, T0); // the first drawer is picking
const game = () => choose(opened(), T0, WORDS[0])!; // they picked the first word

describe("draw & guess", () => {
  test("start: first player draws a word nobody else can see", () => {
    const s = game();
    expect(drawerOf(s)!.userId).toBe("a");
    expect(s.word).toBe(WORDS[0]!);
    expect(s.turns).toBe(people.length * ROUNDS);
    const v = publicView(s)!;
    expect(v.word).toBeUndefined();
    expect(v.used).toBeUndefined();
    expect(v.hint).toBe(WORDS[0]!.replace(/./g, "_").split("").join(" "));
    expect(JSON.stringify(v)).not.toContain(`"${WORDS[0]}"`);
  });

  test("the drawer picks a category's word: nothing to guess before, a full clock after, drawn words aren't offered again", () => {
    const s = opened();
    expect(new Set(WORDS).size).toBe(WORDS.length); // one category per word
    expect(s).toMatchObject({ choosing: true, word: null });
    expect(Date.parse(s.deadline!)).toBe(T0 + CHOOSE_MS);
    expect(choices(s)).toEqual(CATEGORIES);
    expect(guess(s, "b", "tiger", T0).result).toBe("closed");
    expect(choose(s, T0, "not a word")).toBeNull();
    const n = choose(s, T0 + 5000, "tiger")!;
    expect(n).toMatchObject({ choosing: false, word: "tiger" });
    expect(Date.parse(n.deadline!)).toBe(T0 + 5000 + TURN_MS);
    expect(choose(n, T0 + 6000, "lion")).toBeNull(); // already picked
    const next = endTurn(n, T0 + 9000);
    expect(choose(next, T0 + 9000, "lion")).toBeNull(); // still showing the last word
    expect(choose(next, T0 + 9000 + PAUSE_MS, "tiger")).toBeNull();
    expect(choices(next).flatMap((c) => c.words)).not.toContain("tiger");
    expect(WORDS).toContain(choose(next, T0 + 9000 + PAUSE_MS)!.word!); // ran out of time: one is picked
    // Leaving before picking: no word to show, the next person picks at once.
    const left = removePlayer(s, "a", T0);
    expect(left).toMatchObject({ choosing: true, last: null });
    expect(drawerOf(left)!.userId).toBe("b");
    expect(Date.parse(left.startsAt!)).toBe(T0);
  });

  test("a right guess scores by speed, pays the drawer, ignores case and spaces", () => {
    const s = game();
    const r = guess(s, "b", `  ${s.word!.toUpperCase()} `, T0);
    expect(r).toMatchObject({ result: "hit", points: MAX_POINTS });
    expect(r.state.players.find((p) => p.userId === "b")!.score).toBe(MAX_POINTS);
    expect(r.state.players.find((p) => p.userId === "a")!.score).toBe(DRAWER_POINTS);
    expect(guess(s, "b", "not it", T0)).toMatchObject({ result: "miss", state: s });
  });

  test("only players guess: not the drawer, not twice, not listeners who didn't join", () => {
    const s = game();
    expect(guess(s, "a", s.word!, T0).result).toBe("knows");
    const after = guess(s, "b", s.word!, T0).state;
    expect(guess(after, "b", s.word!, T0).result).toBe("knows");
    expect(guess(after, "listener", s.word!, T0)).toMatchObject({ result: "not_player", state: after });
  });

  test("room chat can't say the secret word, whoever types it; other words that contain it are fine", () => {
    const s = { ...game(), word: "ice cream" };
    expect(spoils(s, "is it ICE  cream?")).toBe(true);
    expect(spoils(s, "ice-cream")).toBe(true);
    expect(spoils(s, "nice creamy")).toBe(false);
    expect(spoils(lobbyState(), "ice cream")).toBe(false);
  });

  test("everyone guessing ends the turn: the word is shown, the next drawer starts after the pause", () => {
    let s = game();
    const word = s.word!;
    s = guess(s, "b", word, T0).state;
    s = guess(s, "c", word, T0 + TURN_MS / 2).state;
    expect(s.last).toEqual({ word, drawerId: "a" });
    expect(drawerOf(s)!.userId).toBe("b");
    expect(s).toMatchObject({ choosing: true, word: null });
    expect(Date.parse(s.startsAt!)).toBe(T0 + TURN_MS / 2 + PAUSE_MS);
    expect(guess(s, "c", word, T0 + TURN_MS / 2).result).toBe("closed"); // still in the pause
  });

  test("the game ends after every player drew ROUNDS times", () => {
    let s = game();
    for (let i = 0; i < people.length * ROUNDS; i++) s = endTurn(s, T0);
    expect(s.phase).toBe("finished");
    expect(s.word).toBeNull();
  });

  test("leaving: the drawer leaving passes to the next person; under 2 players ends the game", () => {
    const s = game();
    const n = removePlayer(s, "a", T0);
    expect(n.players.map((p) => p.userId)).toEqual(["b", "c"]);
    expect(drawerOf(n)!.userId).toBe("b");
    const mid = endTurn(s, T0); // b draws
    expect(drawerOf(removePlayer(mid, "a", T0))!.userId).toBe("b"); // someone before the drawer leaves: still b
    expect(removePlayer(removePlayer(s, "b", T0), "c", T0).phase).toBe("finished");
  });
});
