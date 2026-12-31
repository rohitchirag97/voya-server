import { describe, expect, test } from "bun:test";
import { add, clap, dropPerson, dropUnseated, giftCoins, setScore, emptyState, finish, hasParts, joinDuet, leaveDuet, lrcTimes, PER_PERSON, playNext, READY_MS, remove, RuleError, SLACK_MS, started, timeout, type Entry } from "../src/lib/karaoke";
import { audioExt } from "../src/routes/posts";

// Pure rules: no server, no database.
const T0 = 1_000_000;
let n = 0;
const entry = (userId: string, duet = false): Entry => ({ id: `e${++n}`, userId, displayName: userId, avatarUrl: null, songId: "s", title: "Song", artist: "", cover: null, durationMs: 200_000, duet, partner: null });
const person = (userId: string) => ({ userId, displayName: userId, avatarUrl: null });

describe("karaoke queue", () => {
  test("Solo mode survives every change to the queue", () => {
    let s = add({ ...emptyState(), solo: true }, entry("a", true), T0);
    s = add(s, entry("b"), T0);
    s = joinDuet(s, s.current!.id, person("p"));
    s = finish(s, "a", s.current!.id, T0);
    expect(s.solo).toBe(true);
  });

  test("the first song starts a turn at once; later ones wait", () => {
    let s = add(emptyState(), entry("a"), T0);
    expect(s.current?.userId).toBe("a");
    expect(s.current?.startedAt).toBeNull();
    expect(Date.parse(s.current!.deadline)).toBe(T0 + READY_MS);
    s = add(s, entry("b"), T0);
    expect(s.queue.map((q) => q.userId)).toEqual(["b"]);
  });

  test("starting sets the deadline to the song's length plus slack; done passes the turn on", () => {
    let s = add(add(emptyState(), entry("a"), T0), entry("b"), T0);
    const id = s.current!.id;
    expect(() => started(s, "b", id, T0)).toThrow(RuleError);
    s = started(s, "a", id, T0 + 5000);
    expect(Date.parse(s.current!.deadline)).toBe(T0 + 5000 + 200_000 + SLACK_MS);
    s = finish(s, "a", id, T0 + 210_000);
    expect(s.current?.userId).toBe("b");
    expect(finish(s, "a", id, T0)).toBe(s); // a late "done" for the old song does nothing
  });

  test("only the singer skips, unless forced by an admin", () => {
    const s = add(emptyState(), entry("a"), T0);
    expect(() => finish(s, "b", s.current!.id, T0)).toThrow(RuleError);
    expect(finish(s, "b", s.current!.id, T0, true).current).toBeNull();
  });

  test("a turn that never starts, or runs far over, times out", () => {
    const s = add(add(emptyState(), entry("a"), T0), entry("b"), T0);
    expect(timeout(s, T0 + READY_MS - 1)).toBe(s);
    expect(timeout(s, T0 + READY_MS).current?.userId).toBe("b");
  });

  test("queue limits and removing songs", () => {
    let s = add(emptyState(), entry("a"), T0); // singing now, not counted as waiting
    const waiting: Entry[] = [];
    for (let i = 0; i < PER_PERSON; i++) s = add(s, (waiting[i] = entry("a")), T0);
    expect(() => add(s, entry("a"), T0)).toThrow(RuleError);
    expect(() => remove(s, "b", waiting[0]!.id)).toThrow(RuleError);
    expect(remove(s, "a", waiting[0]!.id).queue.length).toBe(PER_PERSON - 1);
    expect(remove(s, "b", waiting[0]!.id, true).queue.length).toBe(PER_PERSON - 1);
  });

  test("seats: waiting songs don't need one; a singer who leaves mid-song loses the turn", () => {
    let s = add(add(emptyState(), entry("a"), T0), entry("b"), T0);
    expect(dropUnseated(s, new Set(), T0)).toBe(s); // not started yet: time to sit down
    s = started(s, "a", s.current!.id, T0);
    const n2 = dropUnseated(s, new Set(["b"]), T0);
    expect(n2.current?.userId).toBe("b");
    expect(dropUnseated(s, new Set(["a"]), T0)).toBe(s);
  });

  test("room duets: one partner joins the open spot, and is dropped if they leave their seat mid-song", () => {
    let s = add(emptyState(), entry("a", true), T0);
    const id = s.current!.id;
    expect(() => joinDuet(s, id, person("a"))).toThrow(RuleError);
    s = joinDuet(s, id, person("b"));
    expect(s.current?.partner?.userId).toBe("b");
    expect(() => joinDuet(s, id, person("c"))).toThrow(RuleError);
    expect(() => leaveDuet(s, id, "c")).toThrow(RuleError);
    expect(leaveDuet(s, id, "b").current?.partner).toBeNull();
    s = started(s, "a", id, T0);
    expect(() => joinDuet(leaveDuet(s, id, "a"), id, person("c"))).toThrow(RuleError); // started: too late
    expect(dropUnseated(s, new Set(["a"]), T0).current?.partner).toBeNull();
    expect(() => joinDuet(add(emptyState(), entry("a"), T0), `e${n}`, person("b"))).toThrow(RuleError); // a solo
  });

  test("an admin moves a waiting song to the front", () => {
    const s = add(add(add(emptyState(), entry("a"), T0), entry("b"), T0), entry("c"), T0);
    const c = s.queue[1]!.id;
    expect(playNext(s, c).queue.map((q) => q.userId)).toEqual(["c", "b"]);
    expect(playNext(s, s.queue[0]!.id)).toBe(s);
    expect(() => playNext(s, s.current!.id)).toThrow(RuleError); // singing now: not waiting
  });

  test("lyric times and audio sniffing", () => {
    expect(lrcTimes("[ti:x]\n[00:12.50]hello\n[01:02]world\n[00:05.1][00:30.00]chorus")).toEqual([5100, 12500, 30000, 62000]);
    const bytes = (s: string) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
    expect(audioExt(bytes("ID3\x04\x00"))).toBe("mp3");
    expect(audioExt(new Uint8Array([0xff, 0xfb, 0x90]))).toBe("mp3");
    expect(audioExt(bytes("\x00\x00\x00\x20ftypM4A "))).toBe("m4a");
    expect(audioExt(bytes("\x89PNG\r\n"))).toBeNull();
    expect(hasParts("[00:01.00][A]me\n[00:02.00][B]you")).toBe(true);
    expect(hasParts("[00:01.00]solo song")).toBe(false);
  });
});

describe("solo claps, coins and the night's board", () => {
  const sing = (s: ReturnType<typeof emptyState>, who: string) => {
    s = add(s, entry(who), T0);
    return started(s, who, s.current!.id, T0);
  };

  test("claps and gift coins count only for the song being sung, in Solo", () => {
    let s = add({ ...emptyState(), solo: true }, entry("a"), T0);
    expect(clap(s, s.current!.id, 3)).toBe(s); // not started yet
    s = started(s, "a", s.current!.id, T0);
    s = clap(s, s.current!.id, 3);
    s = clap(s, s.current!.id, 99); // capped per message
    expect(s.current!.claps).toBe(13);
    expect(clap(s, "other", 1)).toBe(s);
    s = giftCoins(s, "a", 500);
    expect(giftCoins(s, "someone-else", 500)).toBe(s);
    expect(s.current!.coins).toBe(500);
    const k = add(emptyState(), entry("a"), T0);
    const ks = started(k, "a", k.current!.id, T0);
    expect(clap(ks, ks.current!.id, 1)).toBe(ks); // plain Karaoke: no claps
  });

  test("a sung song leaves a result card and ranks singers by claps + coins", () => {
    let s = sing({ ...emptyState(), solo: true }, "a");
    s = giftCoins(clap(s, s.current!.id, 5), "a", 10);
    s = finish(s, "a", s.current!.id, T0);
    expect(s.last).toMatchObject({ singer: { userId: "a" }, claps: 5, coins: 10 });
    s = sing(s, "b");
    s = giftCoins(s, "b", 100);
    s = finish(s, "b", s.current!.id, T0);
    s = sing(s, "a");
    s = finish(s, "a", s.current!.id, T0);
    expect(s.board!.map((r) => [r.userId, r.claps + r.coins, r.songs])).toEqual([["b", 100, 1], ["a", 15, 2]]);
  });

  test("gift coins count in plain Karaoke too (the meter), but only Solo keeps a card", () => {
    let s = add(emptyState(), entry("a"), T0);
    s = started(s, "a", s.current!.id, T0);
    s = giftCoins(s, "a", 300);
    expect(s.current!.coins).toBe(300);
    s = finish(s, "a", s.current!.id, T0);
    expect(s.last).toBeUndefined();
  });

  test("the singer's score is kept (0-100) and goes on the result card", () => {
    let s = add({ ...emptyState(), solo: true }, entry("a"), T0);
    expect(setScore(s, s.current!.id, 50)).toBe(s); // not started
    s = started(s, "a", s.current!.id, T0);
    expect(setScore(s, "other", 50)).toBe(s);
    s = setScore(s, s.current!.id, 140);
    expect(s.current!.score).toBe(100);
    s = setScore(s, s.current!.id, 72.4);
    s = finish(s, "a", s.current!.id, T0);
    expect(s.last!.score).toBe(72);
  });

  test("a song skipped before it starts leaves no card", () => {
    let s = add({ ...emptyState(), solo: true }, entry("a"), T0);
    s = finish(s, "a", s.current!.id, T0);
    expect(s.last).toBeUndefined();
    expect(s.board).toBeUndefined();
  });

  test("a duet partner shares the song's claps and coins", () => {
    let s = add({ ...emptyState(), solo: true }, entry("a", true), T0);
    s = joinDuet(s, s.current!.id, person("p"));
    s = started(s, "a", s.current!.id, T0);
    s = giftCoins(clap(s, s.current!.id, 2), "p", 50);
    s = finish(s, "a", s.current!.id, T0);
    expect(s.board!.map((r) => r.userId).sort()).toEqual(["a", "p"]);
    expect(s.board!.every((r) => r.claps === 2 && r.coins === 50)).toBe(true);
  });
});

test("someone who leaves the room takes their songs with them, sung or not", () => {
  const e = (id: string, userId: string, partner: Entry["partner"] = null): Entry => ({ id, userId, displayName: userId, avatarUrl: null, songId: "s", title: id, artist: "", cover: null, durationMs: 1000, duet: !!partner, partner });
  const pal = { userId: "a", displayName: "a", avatarUrl: null };
  const s = { v: 1, queue: [e("2", "a"), e("3", "b", pal)], current: { ...e("1", "a"), startedAt: null, deadline: new Date(0).toISOString() } };
  const n = dropPerson(s, "a", 0);
  expect(n.current).toMatchObject({ id: "3", partner: null });
  expect(n.queue).toEqual([]);
  expect(dropPerson(n, "zzz", 0)).toBe(n);
});
