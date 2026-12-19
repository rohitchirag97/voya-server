// Banned words (admin panel > Banned words), checked on everything people type that others see: room chat, DMs, family
// chat, names, bios, room titles and post/cover captions. Pure; services/wordFilter.ts loads the list and acts.
//
// People dodge filters, so both the text and the list are folded to one plain spelling first:
// fancy fonts and look-alike letters (𝓯𝓾𝓬𝓴, Cyrillic а) → plain; accents dropped; digits and symbols for letters
// (f4ck, $h1t, @ss) → letters; hidden zero-width characters removed. Any letter may then repeat (fuuuck), and anything
// that isn't a letter counts as a gap, so f.u.c.k, f u c k and f_u_c_k are one word again.
// Each word matches either anywhere (also inside longer words: for long, unmistakable words) or only as a whole word
// (short words, so "class" and "Assam" stay fine when "ass" is banned). Hindi in Devanagari works the same way.

import { LOOKALIKE } from "./impersonation";

export type BannedWord = { word: string; whole: boolean };

const SWAP: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", $: "s", "!": "i", "|": "i" };

// Text to plain letters and spaces.
export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{Cf}/gu, "") // zero-width joiners and other invisible characters
    .replace(/([a-z])\p{M}+/gu, "$1") // accents off Latin letters (Devanagari vowel signs stay: they're part of the word)
    .replace(/./gu, (c) => LOOKALIKE[c] ?? SWAP[c] ?? c)
    .replace(/[^\p{L}\p{M}]+/gu, " ")
    .trim();
}

// The text as words between spaces, letters typed apart (f u c k) joined back up.
function words(text: string) {
  const out: string[] = [];
  let run = "";
  for (const t of fold(text).split(" ")) {
    if ([...t].length === 1) run += t;
    else {
      if (run) out.push(run), (run = "");
      if (t) out.push(t);
    }
  }
  if (run) out.push(run);
  return ` ${out.join(" ")} `;
}

const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Each letter may repeat (fuuuck); with a gap, a word may also be split by single spaces (fu ck).
const pattern = (word: string, gap: string) => [...fold(word).replace(/ /g, "")].map((c) => `${esc(c)}+`).join(gap);

export type Filter = (text: string) => string | null;

// Builds the check for a list: returns the first banned word found in a text, or null.
// Anywhere words match inside any word, or split by spaces from the start of a word (so "top ornament" isn't "porn").
export function compile(list: BannedWord[]): Filter {
  const rules = list.filter((w) => fold(w.word));
  const res = rules.map((w) =>
    w.whole ? new RegExp(`(?<= )${pattern(w.word, " ?")}(?= )`, "u") : new RegExp(`${pattern(w.word, "")}|(?<= )${pattern(w.word, " ?")}`, "u"),
  );
  return (text) => {
    const s = words(text);
    const i = res.findIndex((re) => re.test(s));
    return i < 0 ? null : rules[i]!.word;
  };
}
