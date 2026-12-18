// Horn Clash team members' match-3 board. Pure: the server keeps each member's board and plays every swap here, so a
// changed app can't make animals it didn't earn. The page only animates what the server sends back.
//
// Swap two neighbouring tiles; the swap must line up 3 or more of a kind (across or down). Lines that touch form one
// group. Each group cleared makes one animal for the team's leader: 3 tiles a small one, 4 a medium, 5 or more a big
// one. Tiles above fall into the gaps, new ones drop in from the top, and any new lines clear too (each one counts).

export const COLS = 7;
export const ROWS = 6;
export const KINDS = 5;
export type Board = number[]; // ROWS * COLS kinds (0..KINDS-1), row by row from the top
export type Weight = 1 | 2 | 3;
export type Step = { cleared: number[]; board: Board }; // the cells cleared, then the board once everything has fallen
export class SwapError extends Error {}

export const weightOf = (tiles: number): Weight => (tiles >= 5 ? 3 : tiles === 4 ? 2 : 1);
const MAX_CASCADES = 30;

// Every group of 3+ in a line, lines of the same kind that share a tile joined into one group.
export function groups(b: Board): number[][] {
  const parent = new Map<number, number>();
  const find = (i: number): number => (parent.get(i) === i ? i : find(parent.get(i)!));
  const link = (i: number, j: number) => parent.set(find(i), find(j));
  const run = (cells: number[]) => {
    for (const i of cells) if (!parent.has(i)) parent.set(i, i);
    for (const i of cells.slice(1)) link(i, cells[0]!);
  };
  for (let r = 0; r < ROWS; r++)
    for (let c = 0; c < COLS; ) {
      let e = c + 1;
      while (e < COLS && b[r * COLS + e] === b[r * COLS + c]) e++;
      if (e - c >= 3) run(Array.from({ length: e - c }, (_, k) => r * COLS + c + k));
      c = e;
    }
  for (let c = 0; c < COLS; c++)
    for (let r = 0; r < ROWS; ) {
      let e = r + 1;
      while (e < ROWS && b[e * COLS + c] === b[r * COLS + c]) e++;
      if (e - r >= 3) run(Array.from({ length: e - r }, (_, k) => (r + k) * COLS + c));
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

// Plays a swap of cells a and c. Throws SwapError if it isn't allowed. `shuffled`: no move was left afterwards, so the
// board was dealt again (the last step's board is the new one).
export function swap(b: Board, a: number, c: number, rand = Math.random): { steps: Step[]; made: Weight[]; board: Board; shuffled: boolean } {
  if (![a, c].every((i) => Number.isInteger(i) && i >= 0 && i < ROWS * COLS) || !neighbours(a, c)) throw new SwapError("Swap two tiles next to each other");
  let cur = swapped(b, a, c);
  if (!groups(cur).length) throw new SwapError("No match there");
  const steps: Step[] = [];
  const made: Weight[] = [];
  for (let n = 0; n < MAX_CASCADES; n++) {
    const gs = groups(cur);
    if (!gs.length) break;
    const cleared = new Set(gs.flat());
    for (const g of gs) made.push(weightOf(g.length));
    const next: Board = new Array(ROWS * COLS);
    for (let col = 0; col < COLS; col++) {
      const kept: number[] = [];
      for (let r = ROWS - 1; r >= 0; r--) if (!cleared.has(r * COLS + col)) kept.push(cur[r * COLS + col]!);
      for (let r = ROWS - 1, k = 0; r >= 0; r--, k++) next[r * COLS + col] = k < kept.length ? kept[k]! : Math.floor(rand() * KINDS);
    }
    cur = next;
    steps.push({ cleared: [...cleared].sort((x, y) => x - y), board: cur });
  }
  const shuffled = !hasMove(cur);
  if (shuffled) {
    cur = newBoard(rand);
    steps.push({ cleared: [], board: cur });
  }
  return { steps, made, board: cur, shuffled };
}
