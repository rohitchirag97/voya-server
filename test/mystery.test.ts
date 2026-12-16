import { describe, expect, test } from "bun:test";
import { maskIdentity, MYSTERY_NAME } from "../src/lib/mystery";

const hidden = new Map([["u-shy", "Shy Raj"]]);

describe("hide my identity", () => {
  test("cards, maps keyed by user and text naming them are masked; nothing else changes", () => {
    const at = new Date(0);
    const payload = {
      seats: [{ occupant: { userId: "u-shy", displayName: "Shy Raj", avatarUrl: "a.jpg", level: 30, svip: 6, badges: ["x"], frameId: "f" } }, { occupant: { userId: "u-2", displayName: "Asha", level: 3 } }],
      charisma: { totals: { "u-shy": 900, "u-2": 10 } },
      mentionNames: { "u-shy": "Shy Raj" },
      message: { body: "SVIP6 Shy Raj entered the room", payload: { userId: "u-shy" }, sender: { id: "u-shy", displayName: "Shy Raj" }, createdAt: at },
    };
    const out: any = maskIdentity(payload, hidden, null);
    expect(out.seats[0]!.occupant).toEqual({ userId: "u-shy", displayName: MYSTERY_NAME, avatarUrl: null, svip: 0, badges: [], frameId: null, mystery: true });
    expect(out.seats[1]).toEqual(payload.seats[1]!);
    expect(out.charisma.totals).toEqual({ "u-2": 10 });
    expect(out.mentionNames).toEqual({ "u-shy": MYSTERY_NAME });
    expect(out.message.body).toBe(`SVIP6 ${MYSTERY_NAME} entered the room`);
    expect(out.message.sender.displayName).toBe(MYSTERY_NAME);
    expect(out.message.createdAt).toBe(at);
    expect(payload.seats[0]!.occupant.displayName).toBe("Shy Raj"); // the original is left alone
  });

  test("untouched when nobody hidden is in it, and the hidden person sees themselves", () => {
    const p = { userId: "u-2", displayName: "Asha" };
    expect(maskIdentity(p, hidden, null)).toBe(p);
    const mine = { userId: "u-shy", displayName: "Shy Raj" };
    expect(maskIdentity(mine, hidden, "u-shy")).toBe(mine);
    expect(maskIdentity(mine, new Map(), null)).toBe(mine);
  });
});
