import { describe, expect, test } from "bun:test";
import { compile } from "../src/lib/wordFilter";

const check = compile([
  { word: "fuck", whole: false },
  { word: "chutiya", whole: false },
  { word: "porn", whole: false },
  { word: "ass", whole: true },
  { word: "mc", whole: true },
  { word: "चूतिया", whole: false },
]);

describe("word filter", () => {
  test("catches the usual ways around it", () => {
    for (const t of ["fuck", "FUCK you", "f.u.c.k", "f u c k", "f_u_c_k", "fuuuuck", "fuckkk", "f*ck".replace("*", "u"), "motherfucker", "fu ck off", "ｆｕｃｋ", "𝓯𝓾𝓬𝓴", "f​u​c​k"])
      expect(check(t)).toBe("fuck");
    expect(check("chut1ya")).toBe("chutiya");
    expect(check("ch.u.t.i.y.a")).toBe("chutiya");
    expect(check("tu chutiyaa hai")).toBe("chutiya");
    expect(check("$h0w me p0rn")).toBe("porn");
    expect(check("you @ss")).toBe("ass");
    expect(check("a.s.s")).toBe("ass");
    expect(check("asssss")).toBe("ass");
    expect(check("tu चूतिया है")).toBe("चूतिया");
    expect(check("MC")).toBe("mc");
  });

  test("leaves normal text alone", () => {
    for (const t of ["hello class", "I live in Assam", "pass the ball", "as you like", "top ornament", "massive", "mcdonalds", "hi everyone 😀", "100 coins", "", "   ", "चलो चलते हैं"])
      expect(check(t)).toBeNull();
  });

  test("an empty list allows everything", () => {
    expect(compile([])("fuck")).toBeNull();
  });
});
