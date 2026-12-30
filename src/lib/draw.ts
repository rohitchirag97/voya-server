// Draw & Guess rules, pure: no database, no sockets, no clock (callers pass `now`). The service (services/draw.ts)
// owns time, storage and the strokes; guesses come from the game's own guess box (room chat only refuses the word).
//
// Rules: 2-8 seated players take turns drawing, ROUNDS times each. The drawer picks a category, then a word
// from it (CHOOSE_MS, else one is picked for them), and drawing opens; everyone else sees the word's letter count. Players guess in the game's box; a guess that matches the word scores more the sooner it comes; the drawer scores for every
// right guess. The turn ends when every player has guessed or time runs out, then the word is shown for PAUSE_MS.
// shortcut: no letter hints; add them if turns often end with nobody guessing.

export type Person = { userId: string; displayName: string | null; avatarUrl: string | null };
export type DrawState = {
  v: number; // bumps on every change, so clients drop stale updates
  phase: "lobby" | "playing" | "finished";
  lobby: Person[];
  players: (Person & { score: number })[];
  turn: number; // turns played so far (the game is `turns` long)
  turns: number;
  drawer: number; // index into players
  choosing?: boolean; // the drawer is still picking: no word yet, and `deadline` is when one is picked for them
  word: string | null; // secret: never leaves the server except to the drawer (see publicView)
  used: string[]; // words already drawn this game
  guessed: string[]; // who got this turn's word, in order
  startsAt: string | null; // the drawer may pick (after the pause showing the last word); once picked, when drawing opened, ISO
  deadline: string | null; // the turn (or the picking) ends, ISO
  last: { word: string; drawerId: string } | null; // the word just finished, shown in the pause (null: the turn had none)
};

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 8;
export const ROUNDS = 2;
export const TURN_MS = Number(process.env.DRAW_TURN_MS ?? 80_000);
export const CHOOSE_MS = 20_000;
export const PAUSE_MS = 4_000;
export const MAX_POINTS = 100;
export const MIN_POINTS = 20;
export const DRAWER_POINTS = 25;

// What the drawer picks from: a category first, then one of its words. A word is in one category only.
export const CATEGORIES: { name: string; icon: string; words: string[] }[] = [
  { name: "Food", icon: "🍕", words: ["apple", "banana", "cake", "pizza", "burger", "ice cream", "donut", "carrot", "egg", "cookie", "grapes", "watermelon", "mango", "corn", "bread", "cheese"] },
  { name: "Animals", icon: "🐘", words: ["cat", "dog", "fish", "bird", "lion", "tiger", "elephant", "monkey", "snake", "rabbit", "horse", "cow", "pig", "duck", "frog", "turtle", "spider", "butterfly", "shark", "whale"] },
  { name: "Nature", icon: "🌋", words: ["tree", "flower", "sun", "moon", "star", "cloud", "rain", "rainbow", "mountain", "river", "island", "volcano", "beach", "fire", "snowman"] },
  { name: "Vehicles", icon: "🚗", words: ["car", "bus", "train", "plane", "boat", "bicycle", "rocket", "truck", "helicopter", "tractor", "ship"] },
  { name: "At home", icon: "🏠", words: ["phone", "computer", "television", "camera", "clock", "lamp", "chair", "table", "bed", "door", "window", "key", "ladder", "candle", "book", "pencil", "scissors"] },
  { name: "Things to wear", icon: "👟", words: ["glasses", "hat", "shoe", "sock", "shirt", "crown", "ring", "bag", "umbrella", "watch", "scarf", "gloves"] },
  { name: "Fun and sport", icon: "⚽", words: ["football", "cricket", "trophy", "medal", "balloon", "gift", "kite", "ball", "guitar", "drum", "piano", "tennis"] },
  { name: "People", icon: "👑", words: ["robot", "ghost", "dragon", "alien", "pirate", "king", "queen", "doctor", "teacher", "police", "farmer", "clown"] },
  { name: "Body", icon: "👀", words: ["heart", "smile", "eye", "nose", "hand", "foot", "tooth", "bone", "ear", "hair", "finger", "beard"] },
  { name: "Places", icon: "🏰", words: ["house", "castle", "bridge", "tent", "lighthouse", "windmill", "tower", "school", "hospital", "temple", "well", "stadium"] },
];
export const WORDS = CATEGORIES.flatMap((c) => c.words);

const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
export const drawerOf = (s: DrawState) => (s.phase === "playing" ? s.players[s.drawer]! : null);
const iso = (ms: number) => new Date(ms).toISOString();

export const lobbyState = (v = 0): DrawState => ({ v: v + 1, phase: "lobby", lobby: [], players: [], turn: 0, turns: 0, drawer: 0, word: null, used: [], guessed: [], startsAt: null, deadline: null, last: null });

function pick(used: string[]) {
  const left = WORDS.filter((w) => !used.includes(w));
  return left[Math.floor(Math.random() * left.length)]!; // never empty: a game has at most MAX_PLAYERS * ROUNDS turns
}

// Turn `turn` begins: the drawer picks a word. The first turn of a game opens at once; later ones after the pause.
const begin = (s: DrawState, turn: number, drawer: number, now: number, pause: number): DrawState =>
  ({ ...s, v: s.v + 1, phase: "playing", turn, drawer, choosing: true, word: null, guessed: [], startsAt: iso(now + pause), deadline: iso(now + pause + CHOOSE_MS) });

export const startGame = (s: DrawState, people: Person[], now: number): DrawState =>
  begin({ ...s, used: [], last: null, turns: people.length * ROUNDS, players: people.map((p) => ({ ...p, score: 0 })) }, 0, 0, now, 0);

// The categories with the words not drawn yet this game: the drawer's choices.
export const choices = (s: DrawState) => CATEGORIES.map((c) => ({ ...c, words: c.words.filter((w) => !s.used.includes(w)) })).filter((c) => c.words.length);

// The drawer picked `word`, or ran out of time (none given: a random one): drawing opens with a full clock.
// Null: not one of their choices.
export function choose(s: DrawState, now: number, word = pick(s.used)): DrawState | null {
  if (!s.choosing || Date.parse(s.startsAt!) > now || !WORDS.includes(word) || s.used.includes(word)) return null;
  return { ...s, v: s.v + 1, choosing: false, word, used: [...s.used, word], startsAt: iso(now), deadline: iso(now + TURN_MS) };
}

// The current turn is over (all guessed, time up, drawer gone): show its word, then the next drawer, or the end.
export function endTurn(s: DrawState, now: number): DrawState {
  if (s.phase !== "playing") return s;
  const last = s.word ? { word: s.word, drawerId: drawerOf(s)!.userId } : null; // null: they left before picking
  const done = s.turn + 1 >= s.turns;
  if (done) return { ...s, v: s.v + 1, phase: "finished", choosing: false, word: null, guessed: [], startsAt: null, deadline: null, last };
  return begin({ ...s, last }, s.turn + 1, (s.drawer + 1) % s.players.length, now, last ? PAUSE_MS : 0);
}

// A guess from the game's guess box. Only players may guess: not the drawer, not someone who already got it, and not
// listeners who didn't join. "closed": no turn is open (between turns, or no game).
export type GuessResult = "hit" | "miss" | "closed" | "not_player" | "knows";
export function guess(s: DrawState, userId: string, text: string, now: number): { state: DrawState; result: GuessResult; points: number } {
  const no = (result: GuessResult) => ({ state: s, result, points: 0 });
  if (s.phase !== "playing" || !s.word || !s.startsAt || Date.parse(s.startsAt) > now) return no("closed");
  if (!s.players.some((p) => p.userId === userId)) return no("not_player");
  const drawer = drawerOf(s)!.userId;
  if (drawer === userId || s.guessed.includes(userId)) return no("knows");
  if (norm(text) !== norm(s.word)) return no("miss");
  const left = Math.max(0, Date.parse(s.deadline!) - now) / TURN_MS;
  const points = Math.max(MIN_POINTS, Math.round(MAX_POINTS * left));
  const players = s.players.map((p) => (p.userId === userId ? { ...p, score: p.score + points } : p.userId === drawer ? { ...p, score: p.score + DRAWER_POINTS } : p));
  const n = { ...s, v: s.v + 1, players, guessed: [...s.guessed, userId] };
  return { state: n.guessed.length >= n.players.length - 1 ? endTurn(n, now) : n, result: "hit", points };
}

// Room chat while a word is secret: a message with the word in it is refused, whoever sends it, so chat never gives it away.
const words = (t: string) => ` ${norm(t).replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim()} `;
export const spoils = (s: DrawState, text: string) => s.phase === "playing" && !!s.word && words(text).includes(words(s.word));

// A player leaves mid-game: off the scoreboard. Under MIN_PLAYERS left ends the game; the drawer leaving ends the turn.
export function removePlayer(s: DrawState, userId: string, now: number): DrawState {
  const i = s.players.findIndex((p) => p.userId === userId);
  if (s.phase !== "playing" || i < 0) return s;
  const wasDrawer = drawerOf(s)!.userId === userId;
  const players = s.players.filter((p) => p.userId !== userId);
  if (players.length < MIN_PLAYERS) return { ...s, v: s.v + 1, phase: "finished", players, choosing: false, word: null, guessed: [], startsAt: null, deadline: null, last: s.word ? { word: s.word, drawerId: drawerOf(s)!.userId } : s.last };
  // Keep the same person drawing: everyone after the leaver moves down one place.
  const drawer = i < s.drawer ? s.drawer - 1 : s.drawer;
  const next = { ...s, v: s.v + 1, players, drawer, guessed: s.guessed.filter((g) => g !== userId) };
  // The drawer left: the person after them (now at their index) draws next, so endTurn starts from the one before.
  if (wasDrawer) return endTurn({ ...next, drawer: (i - 1 + players.length) % players.length }, now);
  return next.guessed.length >= players.length - 1 ? endTurn(next, now) : next;
}

// What everyone sees: the word as its letter count ("_ _ _ _   _ _"), never the word itself.
export const publicView = (s: DrawState | null) =>
  s && { ...s, word: undefined, used: undefined, hint: s.word ? s.word.replace(/[^ ]/g, "_").split("").join(" ") : null };
