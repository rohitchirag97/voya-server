// 8 Ball Pool cues, sold in the game's own cue shop for coins. Each stat is a level 0-10; at 10 the edge stays small
// (a good player with the basic cue can still win): +15% force, aim lines 2x as long, +30% spin, +5 s a turn.
// The table page (public/games/pool/index.html) repeats boost() so the shooter's phone plays the same shot.
// shortcut: the list and prices live here, so changing them needs a deploy; move to a table + panel page if they
// change often.
import type { Shot } from "./pool";

export type CueStats = { id: string; force: number; aim: number; spin: number; time: number };
export type Cue = CueStats & {
  name: string;
  price: number; // coins for CUE_DAYS days; 0 = everyone has it
  image: string | null; // games/pool/art/<image>; null = drawn from `colors` (shaft, joint, butt)
  colors: [string, string, string];
};

export const CUE_DAYS = 30;

export const CUES: Cue[] = [
  { id: "classic", name: "Classic", price: 0, force: 0, aim: 0, spin: 0, time: 0, image: "cue-classic.webp", colors: ["#f1dcae", "#5a5a5a", "#8a3a17"] },
  { id: "oak", name: "Oak", price: 20_000, force: 2, aim: 2, spin: 1, time: 1, image: null, colors: ["#e6c28c", "#c9a032", "#6b4320"] },
  { id: "ruby", name: "Ruby", price: 60_000, force: 4, aim: 3, spin: 3, time: 2, image: null, colors: ["#f3dfc0", "#d4a017", "#a3121f"] },
  { id: "sapphire", name: "Sapphire", price: 150_000, force: 6, aim: 5, spin: 5, time: 4, image: null, colors: ["#efe4cf", "#c0c6d0", "#1d4fb8"] },
  { id: "dragon", name: "Dragon", price: 400_000, force: 8, aim: 7, spin: 7, time: 6, image: null, colors: ["#f5e2b8", "#f2c14e", "#1a7a4a"] },
  { id: "royal", name: "Royal", price: 1_000_000, force: 10, aim: 10, spin: 10, time: 10, image: null, colors: ["#fff1cf", "#f2c14e", "#2b0f3f"] },
];

export const BASIC = CUES[0]!;
export const cueById = (id: string) => CUES.find((c) => c.id === id);
export const stats = (c: Cue): CueStats => ({ id: c.id, force: c.force, aim: c.aim, spin: c.spin, time: c.time });

// The shot as the cue plays it: more power and spin than the player could get from the basic cue.
export const boost = (shot: Shot, c: CueStats = BASIC): Shot => {
  const sp = 1 + 0.03 * c.spin;
  return { ...shot, power: shot.power * (1 + 0.015 * c.force), sx: shot.sx * sp, sy: shot.sy * sp };
};
export const timeBonusMs = (c: CueStats = BASIC) => 500 * c.time;
