// Ludo rules, pure: no database, no sockets, no clock. The service (services/ludo.ts) owns time, dice and storage.
//
// Board: a 52-square loop shared by everyone, then a private 5-square home column per colour, then home.
// A token's position is counted from its own colour's start square:
//   -1 = in base, 0..50 = on the loop (0 = its start square), 51..55 = home column, 56 = home.
// Classic rules (as most players know them from Ludo King):
//   - a 6 brings a token out of base onto its start square
//   - exact roll needed to reach home
//   - landing on an opponent on an unsafe loop square sends every opponent token there back to base
//   - starts and star squares are safe; tokens never block each other
//   - a 6, a capture or reaching home earns another roll; a third 6 in a row loses the turn
//   - the first player with all 4 tokens home wins and the game ends
// Options, picked in the lobby:
//   - quick: every token starts on its start square (no waiting for a 6), 2 tokens home wins
//   - teams (2 vs 2, 4 players): opposite colours are partners (red+yellow, green+blue) and never capture each other; a
//     player who is done plays their partner's tokens on their own turns; the team wins when both partners are done

export const COLORS = ["red", "green", "yellow", "blue"] as const;
export const LOOP = 52;
export const LAST_LOOP = 50; // last loop square before turning into the home column
export const HOME = 56;
export const TOKENS = 4;
// Global loop squares where nobody can be captured: each colour's start square and the four stars.
export const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

export type Player = {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  color: number; // index into COLORS; also fixes the start square (color * 13)
  tokens: number[]; // TOKENS positions, see above
  auto: boolean; // left the seat mid-game: the server plays every turn from then on
};

export type LastAction =
  | { kind: "roll"; userId: string; dice: number; auto: boolean }
  | { kind: "pass"; userId: string; dice: number; reason: "NO_MOVE" | "THREE_SIXES"; auto: boolean }
  // userId: whose token moved (the partner's, when playing for them); by: who played it, when that's someone else.
  | { kind: "move"; userId: string; by?: string; dice: number; token: number; from: number; to: number; captured: { userId: string; token: number; from: number }[]; auto: boolean };

export type LudoOptions = { quick: boolean; teams: boolean };

export type LudoState = {
  v: number; // bumps on every change, so clients drop stale updates
  phase: "lobby" | "playing" | "finished";
  // Joined, waiting for the start, each on the colour they picked by tapping a base (color: index into COLORS; missing
  // only in lobbies saved before colours could be picked).
  lobby: { userId: string; displayName: string | null; avatarUrl: string | null; color?: number }[];
  players: Player[]; // in turn order; empty in the lobby
  turn: number; // index into players
  step: "roll" | "move";
  dice: number | null; // the roll waiting to be used (step "move")
  sixes: number; // 6s rolled in a row this turn
  legal: number[]; // tokens that can move with `dice`
  deadline: string | null; // when the server takes over this step (ISO)
  last: LastAction | null;
  winner: string | null; // userId
  winners?: string[]; // everyone who won: the winner, or both partners in 2 vs 2
  options?: LudoOptions; // missing in games saved before options: classic
  playingFor?: string | null; // 2 vs 2: the partner whose tokens the player on turn moves (they're done)
};

export const lobbyState = (v = 0, options?: LudoOptions): LudoState => ({ v, phase: "lobby", lobby: [], players: [], turn: 0, step: "roll", dice: null, sixes: 0, legal: [], deadline: null, last: null, winner: null, ...(options && { options }) });

// Tokens home to be done: all 4, or 2 in a quick game.
export const goal = (s: Pick<LudoState, "options">) => (s.options?.quick ? 2 : TOKENS);
const done = (s: LudoState, p: Player) => p.tokens.filter((t) => t === HOME).length >= goal(s);
// Partners in 2 vs 2 sit opposite: colours 0 and 2, 1 and 3.
const sameSide = (s: LudoState, a: Player, b: Player) => a === b || (!!s.options?.teams && a.color % 2 === b.color % 2);
// Whose tokens the player on turn moves: their own, or (2 vs 2, once they're done) their partner's.
export function moverIndex(s: LudoState) {
  const p = s.players[s.turn]!;
  if (!s.options?.teams || !done(s, p)) return s.turn;
  const partner = s.players.findIndex((o) => o !== p && sameSide(s, o, p));
  return partner < 0 ? s.turn : partner;
}
const withFor = (s: LudoState): LudoState => {
  const i = s.phase === "playing" ? moverIndex(s) : s.turn;
  return { ...s, playingFor: i === s.turn ? null : s.players[i]!.userId };
};

// A free colour for someone who didn't pick one: opposite seats first, so two players face each other.
export const freeColor = (taken: Iterable<number>) => {
  const t = new Set(taken);
  return [0, 2, 1, 3].find((c) => !t.has(c));
};

// Everyone plays the colour they picked (anyone without one gets a free colour); turns go clockwise from red.
export function startGame(state: LudoState, people: LudoState["lobby"]): LudoState {
  const taken = people.flatMap((p) => (p.color === undefined ? [] : [p.color]));
  const seated = people.map((p) => {
    const color = p.color ?? freeColor(taken)!;
    taken.push(color);
    return { userId: p.userId, displayName: p.displayName, avatarUrl: p.avatarUrl, color };
  });
  return {
    ...state,
    v: state.v + 1,
    phase: "playing",
    players: seated.sort((a, b) => a.color - b.color).map((p) => ({ ...p, tokens: Array(TOKENS).fill(state.options?.quick ? 0 : -1), auto: false })),
    turn: 0,
    step: "roll",
    dice: null,
    sixes: 0,
    legal: [],
    last: null,
    winner: null,
    winners: [],
    playingFor: null,
  };
}

// Where a loop position sits on the shared loop, or null off the loop (base, home column, home).
export const globalSquare = (color: number, pos: number) => (pos >= 0 && pos <= LAST_LOOP ? (color * 13 + pos) % LOOP : null);

export function target(pos: number, dice: number) {
  if (pos === -1) return dice === 6 ? 0 : null;
  if (pos === HOME) return null;
  return pos + dice <= HOME ? pos + dice : null;
}

export const legalTokens = (p: Player, dice: number) => p.tokens.flatMap((pos, i) => (target(pos, dice) === null ? [] : [i]));

// Opponent tokens a move would capture.
function capturesAt(state: LudoState, mover: Player, to: number) {
  const sq = globalSquare(mover.color, to);
  if (sq === null || SAFE.has(sq)) return [];
  return state.players.flatMap((o) => (sameSide(state, o, mover) ? [] : o.tokens.flatMap((pos, token) => (globalSquare(o.color, pos) === sq ? [{ userId: o.userId, token, from: pos }] : []))));
}

const nextTurn = (state: LudoState) => (state.turn + 1) % state.players.length;

// Step "roll": apply a die value. Passes the turn when there's nothing to move or on a third 6.
export function roll(state: LudoState, dice: number, auto = false): LudoState {
  const p = state.players[state.turn]!;
  const sixes = dice === 6 ? state.sixes + 1 : 0;
  if (sixes === 3) return withFor({ ...state, v: state.v + 1, turn: nextTurn(state), step: "roll", dice: null, sixes: 0, legal: [], last: { kind: "pass", userId: p.userId, dice, reason: "THREE_SIXES", auto } });
  const legal = legalTokens(state.players[moverIndex(state)]!, dice);
  if (!legal.length) return withFor({ ...state, v: state.v + 1, turn: nextTurn(state), step: "roll", dice: null, sixes: 0, legal: [], last: { kind: "pass", userId: p.userId, dice, reason: "NO_MOVE", auto } });
  return { ...state, v: state.v + 1, step: "move", dice, sixes, legal, last: { kind: "roll", userId: p.userId, dice, auto } };
}

// Step "move": move one of the legal tokens by the rolled dice.
export function move(state: LudoState, token: number, auto = false): LudoState {
  if (state.step !== "move" || state.dice === null || !state.legal.includes(token)) throw new Error("illegal move");
  const dice = state.dice;
  const by = state.players[state.turn]!;
  const mover = state.players[moverIndex(state)]!; // whose token moves
  const from = mover.tokens[token]!;
  const to = target(from, dice)!;
  const captured = capturesAt(state, mover, to);
  const players = state.players.map((p) => {
    if (p === mover) return { ...p, tokens: p.tokens.map((t, i) => (i === token ? to : t)) };
    const lost = captured.filter((c) => c.userId === p.userId).map((c) => c.token);
    return lost.length ? { ...p, tokens: p.tokens.map((t, i) => (lost.includes(i) ? -1 : t)) } : p;
  });
  const last: LastAction = { kind: "move", userId: mover.userId, ...(by !== mover && { by: by.userId }), dice, token, from, to, captured, auto };
  // The game ends when the mover's side is done: just them, or both partners in 2 vs 2.
  const after = { ...state, players };
  const side = players.filter((p) => sameSide(after, p, players[state.players.indexOf(mover)]!));
  if (side.every((p) => done(after, p))) {
    const winners = side.map((p) => p.userId);
    return { ...after, v: state.v + 1, phase: "finished", step: "roll", dice: null, sixes: 0, legal: [], deadline: null, last, winner: winners.includes(by.userId) ? by.userId : winners[0]!, winners, playingFor: null };
  }
  const again = dice === 6 || captured.length > 0 || to === HOME;
  return withFor({ ...after, v: state.v + 1, turn: again ? state.turn : nextTurn(state), step: "roll", dice: null, sixes: again ? state.sixes : 0, legal: [], last });
}

// What the server plays for an absent or timed-out player: capture > reach home > leave base > land safe > furthest along.
export function autoToken(state: LudoState) {
  const p = state.players[moverIndex(state)]!;
  const dice = state.dice!;
  const score = (i: number) => {
    const from = p.tokens[i]!;
    const to = target(from, dice)!;
    const sq = globalSquare(p.color, to);
    if (capturesAt(state, p, to).length) return 5000;
    if (to === HOME) return 4000;
    if (from === -1) return 3000;
    if (sq !== null && SAFE.has(sq)) return 2000 + to;
    return 1000 + to;
  };
  return [...state.legal].sort((a, b) => score(b) - score(a))[0]!;
}
