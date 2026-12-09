// Mahjong Tiles slot rules, pure: no database, no clock. The service (services/mahjong.ts) owns coins and storage.
//   - 5 columns × 4 rows; every cell is drawn on its own from WEIGHTS (the wild only lands in columns 2–4).
//   - Ways: a tile wins when it's in columns 1, 2, 3 (and on) side by side, any row; the wild stands in for any tile.
//     ways = the product of how many matching cells each of those columns has; pay = PAYS[tile][n − 3] × ways units.
//   - Tumble: the winning cells burst, the rest fall, new tiles drop in from the top; repeat while something wins.
//     The k-th win of a spin is multiplied by LADDER[k] (the last step repeats).
//   - Scatter (any column, pays nothing itself): 3 / 4 / 5+ on a spin's first grid give FREE_SPINS free spins, played
//     with the bet that won them on the same LADDER. Free spins never win more free spins (no scatters in them).
//     Free spins get rarer as the bet grows: 3+ scatters stand only with chance KEEP_FREE (by bet), otherwise the
//     scatters past the 2nd are redrawn as ordinary tiles. The scatter's own weight never changes, so the base game
//     pays the same at every bet.
//   - A unit is 1/UNITS_PER_BET of the bet. A spin, free spins included, pays at most MAX_WIN × bet.
// RTP_TARGET (bets up to 1,000) and RTP_TOP (the biggest bets) are checked by seeded simulations in the tests (tumbles
// have no closed form). Only the free-spin chance depends on the bet; every tile is drawn the same way for everyone.

export const TILES = ["dots2", "dots5", "bamboo3", "bamboo6", "wan3", "wan8", "white", "green", "red", "wild", "scatter"] as const;
export type Tile = (typeof TILES)[number];
export const COLS = 5, ROWS = 4;
export const UNITS_PER_BET = 20;
export const LADDER = [1, 2, 3, 5];
export const FREE_SPINS = [10, 12, 15]; // for 3, 4, 5+ scatters
export const MAX_WIN = 2000; // × bet
export const LATER_MAX_WIN = 500; // × bet: the cap for the rest of the day once someone has won the full MAX_WIN today
export const RTP_TARGET = 0.895;
export const RTP_TOP = 0.81;
// Weight of each tile in a cell (columns 1 and 5 have no wild, so their total is lower).
export const WEIGHTS: Record<Tile, number> = { dots2: 24, dots5: 24, bamboo3: 22, bamboo6: 22, wan3: 20, wan8: 20, white: 16, green: 14, red: 12, wild: 4, scatter: 4 };
// Chance (per 1,000) that a free-spin trigger stands: KEEP_FREE[i] while the bet is at most KEEP_BETS[i], the last for more.
export const KEEP_BETS = [1_000, 10_000, 100_000, 1_000_000];
export const KEEP_FREE = [1000, 500, 250, 120, 60];
export function keepFree(bet: number) {
  const i = KEEP_BETS.findIndex((b) => bet <= b);
  return KEEP_FREE[i < 0 ? KEEP_FREE.length - 1 : i]!;
}
// Units for 3 / 4 / 5 columns in a row.
export const PAYS: Record<Exclude<Tile, "wild" | "scatter">, [number, number, number]> = {
  dots2: [2, 4, 8],
  dots5: [2, 4, 8],
  bamboo3: [2, 6, 12],
  bamboo6: [2, 5, 10],
  wan3: [3, 6, 12],
  wan8: [3, 6, 12],
  white: [4, 10, 20],
  green: [6, 16, 30],
  red: [10, 24, 50],
};
const PAYING = Object.keys(PAYS) as (keyof typeof PAYS)[];
const wildCol = (c: number) => c >= 1 && c <= 3;

export type Grid = Tile[][]; // grid[col][row], row 0 at the top
export type Win = { tile: keyof typeof PAYS; columns: number; ways: number; units: number };
export type Step = { grid: Grid; wins: Win[]; burst: [number, number][]; mult: number; units: number }; // units after the ladder

// `rand(n)` returns an integer in [0, n); the service passes crypto.randomInt. sw: the scatter's weight (0: none).
export function drawTile(rand: (n: number) => number, col: number, sw: number = WEIGHTS.scatter): Tile {
  const w = (t: Tile) => (t === "scatter" ? sw : t === "wild" && !wildCol(col) ? 0 : WEIGHTS[t]);
  let r = rand(TILES.reduce((s, t) => s + w(t), 0));
  for (const t of TILES) if ((r -= w(t)) < 0) return t;
  throw new Error("unreachable");
}

export const drawGrid = (rand: (n: number) => number, sw: number = WEIGHTS.scatter): Grid =>
  Array.from({ length: COLS }, (_, c) => Array.from({ length: ROWS }, () => drawTile(rand, c, sw)));

// Every win on this grid, and the cells that burst.
export function findWins(grid: Grid) {
  const wins: Win[] = [];
  const burst = new Set<string>();
  for (const tile of PAYING) {
    const counts: number[] = [];
    for (let c = 0; c < COLS; c++) {
      const n = grid[c]!.filter((t) => t === tile || t === "wild").length;
      if (!n) break;
      counts.push(n);
    }
    if (counts.length < 3) continue;
    const ways = counts.reduce((a, b) => a * b, 1);
    wins.push({ tile, columns: counts.length, ways, units: PAYS[tile][counts.length - 3]! * ways });
    for (let c = 0; c < counts.length; c++) grid[c]!.forEach((t, r) => (t === tile || t === "wild") && burst.add(`${c},${r}`));
  }
  return { wins, burst: [...burst].map((k) => k.split(",").map(Number) as [number, number]) };
}

// Burst cells go, the rest fall to the bottom, new tiles fill the top.
export function tumble(grid: Grid, burst: [number, number][], rand: (n: number) => number, sw: number = WEIGHTS.scatter): Grid {
  return grid.map((col, c) => {
    const keep = col.filter((_, r) => !burst.some(([bc, br]) => bc === c && br === r));
    return [...Array.from({ length: ROWS - keep.length }, () => drawTile(rand, c, sw)), ...keep];
  });
}

const scatters = (grid: Grid) => grid.flat().filter((t) => t === "scatter").length;
export const freeSpinsFor = (n: number) => (n < 3 ? 0 : FREE_SPINS[Math.min(n, 5) - 3]!);

// One spin's tumbles, each win on its ladder step; stops early once `room` units are reached (the cap).
function tumbles(rand: (n: number) => number, sw: number, room: number, grid = drawGrid(rand, sw)) {
  const steps: Step[] = [];
  let total = 0;
  for (let k = 0; ; k++) {
    const { wins, burst } = findWins(grid);
    const mult = LADDER[Math.min(k, LADDER.length - 1)]!;
    const units = wins.reduce((s, w) => s + w.units, 0) * mult;
    steps.push({ grid, wins, burst, mult, units });
    total += units;
    if (!wins.length || total >= room) break;
    grid = tumble(grid, burst, rand, sw);
  }
  return { steps, units: total };
}

// A whole spin at this bet: every step the phone animates, then any free spins it won (no scatters in those, so
// no more free spins), and the total in units (capped).
export type FreeSpin = { steps: Step[] };
export function play(rand: (n: number) => number, bet: number) {
  const cap = MAX_WIN * UNITS_PER_BET;
  let first = drawGrid(rand);
  if (scatters(first) >= 3 && rand(1000) >= keepFree(bet)) {
    let seen = 0; // not this time: keep 2 scatters, redraw the rest as ordinary tiles
    first = first.map((col, c) => col.map((t) => (t === "scatter" && ++seen > 2 ? drawTile(rand, c, 0) : t)));
  }
  const base = tumbles(rand, WEIGHTS.scatter, cap, first);
  let total = base.units;
  const freeSpins = total < cap ? freeSpinsFor(scatters(base.steps[0]!.grid)) : 0;
  const free: FreeSpin[] = [];
  for (let left = freeSpins; left > 0 && total < cap; left--) {
    const r = tumbles(rand, 0, cap - total);
    total += r.units;
    free.push({ steps: r.steps });
  }
  return { steps: base.steps, freeSpins, free, units: Math.min(total, cap), capped: total >= cap };
}

// The same spin cut down to a lower cap: everything up to the step that reached it (free spins included), capped.
export function capTo(spin: ReturnType<typeof play>, maxWin: number) {
  const cap = maxWin * UNITS_PER_BET;
  if (spin.units < cap) return spin;
  let total = 0;
  const cut = (steps: Step[]) => {
    const kept: Step[] = [];
    for (const s of steps) {
      if (total >= cap) break;
      kept.push(s);
      total += s.units;
    }
    return kept;
  };
  const steps = cut(spin.steps);
  const free: FreeSpin[] = [];
  for (const f of spin.free) if (total < cap) free.push({ ...f, steps: cut(f.steps) });
  return { ...spin, steps, free, units: cap, capped: true };
}

// Coins a spin pays: whole coins, rounded down.
export const payoutOf = (bet: number, units: number) => Math.floor((bet * units) / UNITS_PER_BET);
