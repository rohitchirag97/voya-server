// Mahjong Tiles slot rules, pure: no database, no clock. The service (services/mahjong.ts) owns coins and storage.
//   - 5 columns × 4 rows; every cell is drawn on its own from WEIGHTS (the wild only lands in columns 2–4).
//   - Ways: a tile wins when it's in columns 1, 2, 3 (and on) side by side, any row; the wild stands in for any tile.
//     ways = the product of how many matching cells each of those columns has; pay = PAYS[tile][n − 3] × ways units.
//   - Tumble: the winning cells burst, the rest fall, new tiles drop in from the top; repeat while something wins.
//     The k-th win of a spin is multiplied by LADDER[k] (the last step repeats).
//   - A unit is 1/20 of the bet. A spin pays at most MAX_WIN × bet.
// RTP_TARGET is checked by a seeded simulation in the tests (tumbles have no closed form). Never pick tiles from bets.

export const TILES = ["dots2", "dots5", "bamboo3", "bamboo6", "wan3", "wan8", "white", "green", "red", "wild"] as const;
export type Tile = (typeof TILES)[number];
export const COLS = 5, ROWS = 4;
export const UNITS_PER_BET = 20;
export const LADDER = [1, 2, 3, 5];
export const MAX_WIN = 2000; // × bet
export const LATER_MAX_WIN = 500; // × bet: the cap for the rest of the day once someone has won the full MAX_WIN today
export const RTP_TARGET = 0.96;
// Weight of each tile in a cell (columns 1 and 5 have no wild, so their total is lower).
export const WEIGHTS: Record<Tile, number> = { dots2: 12, dots5: 12, bamboo3: 11, bamboo6: 11, wan3: 10, wan8: 10, white: 8, green: 7, red: 6, wild: 2 };
// Units for 3 / 4 / 5 columns in a row.
export const PAYS: Record<Exclude<Tile, "wild">, [number, number, number]> = {
  dots2: [2, 4, 8],
  dots5: [2, 4, 8],
  bamboo3: [2, 6, 12],
  bamboo6: [2, 5, 10],
  wan3: [4, 6, 12],
  wan8: [4, 6, 12],
  white: [4, 10, 20],
  green: [6, 16, 30],
  red: [10, 24, 50],
};
const PAYING = Object.keys(PAYS) as (keyof typeof PAYS)[];
const wildCol = (c: number) => c >= 1 && c <= 3;

export type Grid = Tile[][]; // grid[col][row], row 0 at the top
export type Win = { tile: keyof typeof PAYS; columns: number; ways: number; units: number };
export type Step = { grid: Grid; wins: Win[]; burst: [number, number][]; mult: number; units: number }; // units after the ladder

// `rand(n)` returns an integer in [0, n); the service passes crypto.randomInt.
export function drawTile(rand: (n: number) => number, col: number): Tile {
  const tiles = wildCol(col) ? TILES : TILES.filter((t) => t !== "wild");
  let r = rand(tiles.reduce((s, t) => s + WEIGHTS[t], 0));
  for (const t of tiles) if ((r -= WEIGHTS[t]) < 0) return t;
  throw new Error("unreachable");
}

export const drawGrid = (rand: (n: number) => number): Grid =>
  Array.from({ length: COLS }, (_, c) => Array.from({ length: ROWS }, () => drawTile(rand, c)));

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
export function tumble(grid: Grid, burst: [number, number][], rand: (n: number) => number): Grid {
  return grid.map((col, c) => {
    const keep = col.filter((_, r) => !burst.some(([bc, br]) => bc === c && br === r));
    return [...Array.from({ length: ROWS - keep.length }, () => drawTile(rand, c)), ...keep];
  });
}

// A whole spin: every step the phone animates, and the total in units (capped).
export function play(rand: (n: number) => number) {
  const steps: Step[] = [];
  let grid = drawGrid(rand), total = 0;
  for (let k = 0; ; k++) {
    const { wins, burst } = findWins(grid);
    const mult = LADDER[Math.min(k, LADDER.length - 1)]!;
    const units = wins.reduce((s, w) => s + w.units, 0) * mult;
    steps.push({ grid, wins, burst, mult, units });
    total += units;
    if (!wins.length || total >= MAX_WIN * UNITS_PER_BET) break;
    grid = tumble(grid, burst, rand);
  }
  return { steps, units: Math.min(total, MAX_WIN * UNITS_PER_BET), capped: total >= MAX_WIN * UNITS_PER_BET };
}

// The same spin cut down to a lower cap: the steps up to where it got there, and the capped total.
export function capTo(spin: ReturnType<typeof play>, maxWin: number) {
  const cap = maxWin * UNITS_PER_BET;
  if (spin.units < cap) return spin;
  const steps: Step[] = [];
  let total = 0;
  for (const s of spin.steps) {
    steps.push(s);
    if ((total += s.units) >= cap) break;
  }
  return { steps, units: cap, capped: true };
}

// Coins a spin pays: whole coins, rounded down.
export const payoutOf = (bet: number, units: number) => Math.floor((bet * units) / UNITS_PER_BET);
