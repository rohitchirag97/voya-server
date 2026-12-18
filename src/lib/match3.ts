// Horn Clash team members' match-3 board. Pure: the server keeps each member's board and plays every swap here, so a
// changed app can't charge units it didn't earn. The page only animates what the server sends back.
//
// Swap two neighbouring tiles; the swap must line up 3 or more of a kind (across or down). Every cleared tile charges
// its kind's unit for the team's leader (lib/horn.ts UNITS). Tiles above fall into the gaps, new ones drop in from the
// top, and any new lines clear too: each wave of a chain counts for more points.
//
// Special tiles: a line of 4 leaves a line tile (it clears its whole row, or column if the 4 stood up and down); 5 or
// more, or an L/T shape, leaves a cross tile (row and column). A special clears its lines when it's matched itself.

export const COLS = 7;
export const ROWS = 6;
export const KINDS = 5;
// A cell is kind + 10 * special. special: 0 plain, 1 clears its row, 2 its column, 3 both.
export type Board = number[]; // ROWS * COLS cells, row by row from the top
export const kindOf = (v: number) => v % 10;
export const specialOf = (v: number) => Math.floor(v / 10);
// The cells cleared (blasts: the specials that went off), any special made, then the board once everything has fallen.
export type Step = { cleared: number[]; blasts: number[]; made: { i: number; v: number }[]; board: Board };
export class SwapError extends Error {}

const MAX_CASCADES = 30;
export const POINTS_PER_TILE = 20;

// Every group of 3+ in a line, lines of the same kind that share a tile joined into one group.
export function groups(b: Board): number[][] {
  const parent = new Map<number, number>();
  const find = (i: number): number => (parent.get(i) === i ? i : find(parent.get(i)!));
  const link = (i: number, j: number) => parent.set(find(i), find(j));
  const run = (cells: number[]) => {
    for (const i of cells) if (!parent.has(i)) parent.set(i, i);
    for (const i of cells.slice(1)) link(i, cells[0]!);
  };
  const k = (i: number) => kindOf(b[i]!);
  for (let r = 0; r < ROWS; r++)
    for (let c = 0; c < COLS; ) {
      let e = c + 1;
      while (e < COLS && k(r * COLS + e) === k(r * COLS + c)) e++;
      if (e - c >= 3) run(Array.from({ length: e - c }, (_, n) => r * COLS + c + n));
      c = e;
    }
  for (let c = 0; c < COLS; c++)
    for (let r = 0; r < ROWS; ) {
      let e = r + 1;
      while (e < ROWS && k(e * COLS + c) === k(r * COLS + c)) e++;
      if (e - r >= 3) run(Array.from({ length: e - r }, (_, n) => (r + n) * COLS + c));
      r = e;
    }
  const out = new Map<number, number[]>();
  for (const i of parent.keys()) out.set(find(i), [...(out.get(find(i)) ?? []), i]);
  return [...out.values()];
}

const swapped = (b: Board, a: number, c: number) => {
  const n = [...b];
  [n[a], n[c]] = [n[c]!, n[a]!];
  return n;
};
const neighbours = (a: number, c: number) => Math.abs(a - c) === COLS || (Math.abs(a - c) === 1 && Math.floor(a / COLS) === Math.floor(c / COLS));

export function hasMove(b: Board) {
  for (let i = 0; i < b.length; i++) {
    if ((i + 1) % COLS && groups(swapped(b, i, i + 1)).length) return true;
    if (i + COLS < b.length && groups(swapped(b, i, i + COLS)).length) return true;
  }
  return false;
}

// A fresh board with nothing lined up yet and at least one move.
export function newBoard(rand = Math.random): Board {
  for (;;) {
    const b: Board = [];
    for (let i = 0; i < ROWS * COLS; i++) {
      let k: number;
      do k = Math.floor(rand() * KINDS);
      while ((i % COLS >= 2 && b[i - 1] === k && b[i - 2] === k) || (i >= 2 * COLS && b[i - COLS] === k && b[i - 2 * COLS] === k));
      b.push(k);
    }
    if (hasMove(b)) return b;
  }
}

// What a group of 4+ leaves behind, or null for 3.
function specialFor(g: number[]): number | null {
  if (g.length < 4) return null;
  const sameRow = g.every((i) => Math.floor(i / COLS) === Math.floor(g[0]! / COLS));
  const sameCol = g.every((i) => i % COLS === g[0]! % COLS);
  if (g.length === 4 && sameRow) return 1;
  if (g.length === 4 && sameCol) return 2;
  return 3;
}
// The cells a special at i clears.
export function blastCells(i: number, sp: number): number[] {
  const r = Math.floor(i / COLS), c = i % COLS, out: number[] = [];
  if (sp & 1) for (let x = 0; x < COLS; x++) out.push(r * COLS + x);
  if (sp & 2) for (let y = 0; y < ROWS; y++) out.push(y * COLS + c);
  return out;
}

// Plays a swap of cells a and c. Throws SwapError if it isn't allowed.
// tiles: cleared tiles by kind (they charge the units); points: this swap's score; waves: how many clears chained.
export function swap(b: Board, a: number, c: number, rand = Math.random): { steps: Step[]; tiles: number[]; points: number; waves: number; board: Board } {
  if (![a, c].every((i) => Number.isInteger(i) && i >= 0 && i < ROWS * COLS) || !neighbours(a, c)) throw new SwapError("Swap two tiles next to each other");
  let cur = swapped(b, a, c);
  if (!groups(cur).length) throw new SwapError("No match there");
  const steps: Step[] = [];
  const tiles = new Array<number>(KINDS).fill(0);
  let points = 0;
  for (let wave = 0; wave < MAX_CASCADES; wave++) {
    const gs = groups(cur);
    if (!gs.length) break;
    const cleared = new Set(gs.flat());
    // 4+ leaves a special where the swap landed (or in the group's middle on a chain); that cell stays.
    const made: { i: number; v: number }[] = [];
    for (const g of gs) {
      const sp = specialFor(g);
      if (sp === null) continue;
      const at = wave === 0 && g.includes(c) ? c : wave === 0 && g.includes(a) ? a : [...g].sort((x, y) => x - y)[g.length >> 1]!;
      made.push({ i: at, v: kindOf(cur[at]!) + 10 * sp });
    }
    // Specials caught in the clear go off, and can set off others.
    const blasts: number[] = [];
    const queue = [...cleared].filter((i) => specialOf(cur[i]!));
    while (queue.length) {
      const i = queue.pop()!;
      if (blasts.includes(i)) continue;
      blasts.push(i);
      for (const j of blastCells(i, specialOf(cur[i]!)))
        if (!cleared.has(j)) {
          cleared.add(j);
          if (specialOf(cur[j]!)) queue.push(j);
        }
    }
    for (const m of made) cleared.delete(m.i);
    for (const i of cleared) tiles[kindOf(cur[i]!)]!++;
    points += cleared.size * POINTS_PER_TILE * (wave + 1);
    const placed = [...cur];
    for (const m of made) placed[m.i] = m.v;
    const next: Board = new Array(ROWS * COLS);
    for (let col = 0; col < COLS; col++) {
      const kept: number[] = [];
      for (let r = ROWS - 1; r >= 0; r--) if (!cleared.has(r * COLS + col)) kept.push(placed[r * COLS + col]!);
      for (let r = ROWS - 1, k = 0; r >= 0; r--, k++) next[r * COLS + col] = k < kept.length ? kept[k]! : Math.floor(rand() * KINDS);
    }
    cur = next;
    steps.push({ cleared: [...cleared].sort((x, y) => x - y), blasts, made, board: cur });
  }
  if (!hasMove(cur)) {
    cur = newBoard(rand); // no move left: deal again
    steps.push({ cleared: [], blasts: [], made: [], board: cur });
  }
  return { steps, tiles, points, waves: steps.filter((s) => s.cleared.length).length, board: cur };
}
