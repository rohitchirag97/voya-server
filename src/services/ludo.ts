import { randomInt } from "node:crypto";
import { eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { rooms, users, type User } from "../db/schema";
import { emitToRoom, io } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { autoToken, COLORS, freeColor, lobbyState, move, roll, startGame, TOKENS, type LudoOptions, type LudoState } from "../lib/ludo";
import { assertCanModerateIn, assertMember, assertRoomAdmin, getRoom, getSeats, systemMessage, userSummary } from "./rooms";
import { announceToAllRooms } from "./svip";

// Ludo mode for a room. The owner/admins switch it on; seated people join (2-4) and the owner/admins start the game.
// The server rolls the dice and enforces every rule (lib/ludo.ts); phones only ask to roll or to move a token.
// Everyone in the room can watch: the board page follows the `ludo:<roomId>` channel.
//
// shortcut: games live in memory (written through to rooms.ludo on every change) and the clock is one in-process
// ticker, so this is only correct with one server instance; move the clock to a shared scheduler before scaling out.

export const TURN_MS = Number(process.env.LUDO_TURN_MS ?? 15_000);
export const QUICK_TURN_MS = Number(process.env.LUDO_QUICK_TURN_MS ?? 10_000);
const turnMs = (s: LudoState) => (s.options?.quick ? QUICK_TURN_MS : TURN_MS);
const AUTO_MS = Number(process.env.LUDO_AUTO_MS ?? 1_200); // pace of server-played moves, so watchers can follow them
const MAX_PLAYERS = 4;
export const channel = (roomId: string) => `ludo:${roomId}`;
export const tokenSchema = z.number().int().min(0).max(TOKENS - 1);
export const colorSchema = z.number().int().min(0).max(COLORS.length - 1);

// Discovery: a joined lobby player can ask every open room for players, once a minute per room.
export const DISCOVER_MS = Number(process.env.LUDO_DISCOVER_MS ?? 60_000);
const discovered = new Map<string, number>(); // roomId -> when it last asked

const games = new Map<string, LudoState>(); // rooms in Ludo mode -> current state (mirror of rooms.ludo)
// Rooms where the server is finishing the current turn for a player who timed out ("takes the wheel for that turn only").
const takeover = new Set<string>();

// One action per room at a time, in arrival order.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(roomId) ?? Promise.resolve()).then(fn, fn);
  queues.set(roomId, run.catch(() => {}));
  return run;
}

export const view = (roomId: string, s: LudoState | null) => ({ roomId, state: s, serverNow: new Date() });

async function load(roomId: string) {
  if (games.has(roomId)) return games.get(roomId)!;
  const room = await getRoom(roomId);
  if (room.ludo) games.set(roomId, room.ludo);
  return room.ludo;
}

async function save(roomId: string, s: LudoState | null) {
  await db.update(rooms).set({ ludo: s }).where(eq(rooms.id, roomId));
  if (s) games.set(roomId, s);
  else {
    games.delete(roomId);
    takeover.delete(roomId);
    discovered.delete(roomId);
  }
  io.to(channel(roomId)).emit("ludo:state", view(roomId, s));
  return s;
}

const need = async (roomId: string) => {
  const s = await load(roomId);
  if (!s) throw new AppError("LUDO_OFF", 409, "Ludo isn't on in this room");
  return s;
};

const seatedIds = async (roomId: string) => new Set((await getSeats(roomId)).flatMap((x) => (x.occupant ? [x.occupant.userId] : [])));

async function person(userId: string) {
  const [u] = await db.select({ userId: userSummary.userId, displayName: userSummary.displayName, avatarUrl: userSummary.avatarUrl }).from(users).where(eq(users.id, userId));
  return u!;
}

// ---------- mode, lobby, start ----------

export async function setMode(actor: User, roomId: string, on: boolean) {
  await assertRoomAdmin(roomId, actor.id);
  const room = await getRoom(roomId);
  if (room.kind === "LIVE") throw new AppError("LUDO_NOT_IN_LIVE", 400, "Ludo is for audio rooms");
  if (on && room.horn) throw new AppError("HORN_ON", 409, "Turn off Horn Clash first");
  if (on && room.race) throw new AppError("RACE_ON", 409, "Turn off Voya Racers first");
  if (on && room.video) throw new AppError("VIDEO_ON", 409, "Turn off Video mode first");
  if (on && room.pool) throw new AppError("POOL_ON", 409, "Turn off 8 Ball Pool first");
  if (on && room.carrom) throw new AppError("CARROM_ON", 409, "Turn off Carrom first");
  if (on && room.wheel) throw new AppError("WHEEL_ON", 409, "Turn off the Wheel first");
  if (on && room.chess) throw new AppError("CHESS_ON", 409, "Turn off Chess first");
  if (on && room.karaoke) throw new AppError("KARAOKE_ON", 409, "Turn off Karaoke first");
  if (on && room.mafia) throw new AppError("MAFIA_ON", 409, "Turn off Mafia first");
  if (on && room.draw) throw new AppError("DRAW_ON", 409, "Turn off Draw & Guess first");
  const changed = await serial(roomId, async () => {
    const cur = await load(roomId);
    if (!!cur === on) return false;
    await save(roomId, on ? lobbyState() : null);
    return true;
  });
  if (changed) {
    emitToRoom(roomId, "room:ludo", { roomId, on });
    await systemMessage(roomId, on ? `${actor.displayName} switched the room to Ludo. Take a seat and join the game!` : `${actor.displayName} turned Ludo off`, { kind: "LUDO", userId: actor.id });
  }
  return { on };
}

// The board page: the current state (and from then on every change on the channel), plus who is looking,
// so it shows Start only to the owner/admins. The server still checks every action.
export async function watch(user: User, roomId: string) {
  await assertMember(roomId, user.id);
  const admin = await assertRoomAdmin(roomId, user.id).then(() => true, () => false);
  return { ...view(roomId, await load(roomId)), me: { userId: user.id, admin } };
}

// Join on a colour (tapping its base on the board), or switch to another free one. No colour: any free one.
export const join = (user: User, roomId: string, color?: number) =>
  serial(roomId, async () => {
    let s = await need(roomId);
    if (s.phase === "playing") throw new AppError("LUDO_IN_PROGRESS", 409, "A game is being played. Join the next one.");
    if (s.phase === "finished") s = lobbyState(s.v, s.options); // the first join after a game opens the next lobby (same options)
    if (!(await seatedIds(roomId)).has(user.id)) throw new AppError("LUDO_SEAT_REQUIRED", 403, "Take a seat to play");
    const me = s.lobby.find((p) => p.userId === user.id);
    const others = s.lobby.filter((p) => p.userId !== user.id);
    const taken = others.flatMap((p) => (p.color === undefined ? [] : [p.color]));
    if (me && (color === undefined || color === me.color) && me.color !== undefined) return s; // already there
    const pick = color ?? (me?.color !== undefined && !taken.includes(me.color) ? me.color : freeColor(taken));
    if (pick === undefined) throw new AppError("LUDO_FULL", 409, "This game already has 4 players");
    if (taken.includes(pick)) throw new AppError("LUDO_COLOR_TAKEN", 409, "Someone already picked that colour");
    const entry = { ...(me ?? (await person(user.id))), color: pick };
    return save(roomId, { ...s, v: s.v + 1, lobby: me ? s.lobby.map((p) => (p.userId === user.id ? entry : p)) : [...s.lobby, entry] });
  });

// The owner/admins take someone out of the lobby (same rules as any room moderation: admins can't remove the owner or
// other admins). They stay in the room and can pick a colour again.
export async function removeFromLobby(actor: User, roomId: string, userId: string) {
  await assertCanModerateIn(roomId, actor.id, userId);
  return serial(roomId, async () => {
    const s = await need(roomId);
    if (s.phase !== "lobby") throw new AppError("LUDO_NOT_LOBBY", 409, "Players can only be removed before the game starts");
    if (!s.lobby.some((p) => p.userId === userId)) return s;
    return save(roomId, { ...s, v: s.v + 1, lobby: s.lobby.filter((p) => p.userId !== userId) });
  });
}

export const leaveLobby = (user: User, roomId: string) =>
  serial(roomId, async () => {
    const s = await need(roomId);
    if (s.phase !== "lobby" || !s.lobby.some((p) => p.userId === user.id)) return s;
    return save(roomId, { ...s, v: s.v + 1, lobby: s.lobby.filter((p) => p.userId !== user.id) });
  });

// A banner in every open room: "<name> is looking for N more Ludo players", tap to come to this room and take a seat.
export async function discover(user: User, roomId: string) {
  const room = await getRoom(roomId);
  if (room.privacy !== "PUBLIC") throw new AppError("LUDO_DISCOVER_PUBLIC", 409, "Only public rooms can look for players");
  const s = await need(roomId);
  if (s.phase !== "lobby" || !s.lobby.some((p) => p.userId === user.id)) throw new AppError("LUDO_DISCOVER_JOIN", 409, "Join the game first");
  const open = MAX_PLAYERS - s.lobby.length;
  if (open <= 0) throw new AppError("LUDO_FULL", 409, "This game already has 4 players");
  const wait = (discovered.get(roomId) ?? 0) + DISCOVER_MS - Date.now();
  if (wait > 0) throw new AppError("LUDO_DISCOVER_WAIT", 429, `Already looking for players. Try again in ${Math.ceil(wait / 1000)}s`);
  discovered.set(roomId, Date.now());
  announceToAllRooms(user, { kind: "LUDO_INVITE", roomId, roomTitle: room.title, open });
  return { open };
}

// The owner/admins pick the kind of game before starting: Quick and/or 2 vs 2.
export const optionsSchema = z.object({ quick: z.boolean(), teams: z.boolean() });
export async function setOptions(actor: User, roomId: string, options: LudoOptions) {
  await assertRoomAdmin(roomId, actor.id);
  return serial(roomId, async () => {
    let s = await need(roomId);
    if (s.phase === "playing") throw new AppError("LUDO_IN_PROGRESS", 409, "Change the game type after this game");
    if (s.phase === "finished") s = lobbyState(s.v, s.options);
    return save(roomId, { ...s, v: s.v + 1, options });
  });
}

export async function start(actor: User, roomId: string) {
  await assertRoomAdmin(roomId, actor.id);
  const s = await serial(roomId, async () => {
    const cur = await need(roomId);
    if (cur.phase !== "lobby") throw new AppError("LUDO_NOT_READY", 409, "Open a new lobby first");
    const seated = await seatedIds(roomId);
    const people = cur.lobby.filter((p) => seated.has(p.userId)); // anyone who left their seat since joining is out
    if (people.length < 2) throw new AppError("LUDO_NEED_PLAYERS", 409, "At least 2 seated players must join");
    if (cur.options?.teams && people.length !== 4) throw new AppError("LUDO_TEAMS_NEED_4", 409, "2 vs 2 needs 4 seated players");
    return next(roomId, startGame(cur, people));
  });
  const name = (c: number) => s!.players.find((p) => p.color === c)?.displayName ?? "?";
  const who = s!.options?.teams ? `${name(0)} & ${name(2)} vs ${name(1)} & ${name(3)}` : s!.players.map((p) => p.displayName).join(" vs ");
  await systemMessage(roomId, `${s!.options?.quick ? "Quick Ludo" : "Ludo"} started: ${who}`, { kind: "LUDO", userId: actor.id });
  return s;
}

// ---------- turns ----------

// House rule, so pawns get out of the base: with every token still at base a third of rolls are a forced 6 (~44% a 6,
// vs 17%); with some at base, a tenth are (~25%). Once all are out, fair dice.
export const sixBoost = (tokens: number[]) => (tokens.every((t) => t === -1) ? 3 : tokens.some((t) => t === -1) ? 10 : 0);
const dice = (s: LudoState) => {
  const boost = sixBoost(s.players[s.turn]!.tokens);
  return boost && randomInt(boost) === 0 ? 6 : randomInt(1, 7);
};

function current(s: LudoState, userId: string, step: "roll" | "move") {
  if (s.phase !== "playing") throw new AppError("LUDO_NOT_PLAYING", 409, "No game is running");
  if (s.players[s.turn]!.userId !== userId) throw new AppError("LUDO_NOT_YOUR_TURN", 409, "It's not your turn");
  if (s.step !== step) throw new AppError("LUDO_WRONG_STEP", 409, step === "roll" ? "Move a token first" : "Roll the dice first");
}

export const rollDice = (user: User, roomId: string) =>
  serial(roomId, async () => {
    const s = await need(roomId);
    current(s, user.id, "roll");
    return next(roomId, roll(s, dice(s)));
  });

export const moveToken = (user: User, roomId: string, token: number) =>
  serial(roomId, async () => {
    const s = await need(roomId);
    current(s, user.id, "move");
    if (!s.legal.includes(token)) throw new AppError("LUDO_ILLEGAL_MOVE", 409, "That token can't move");
    return next(roomId, move(s, token));
  });

// After every change: end the game, or set up the next step and its clock. A player who is no longer seated becomes
// server-played for the rest of the game; a timed-out player only for the rest of the current turn.
async function next(roomId: string, s: LudoState) {
  if (s.phase === "finished") {
    takeover.delete(roomId);
    await save(roomId, s);
    const names = (s.winners?.length ? s.winners : [s.winner]).map((id) => s.players.find((p) => p.userId === id)?.displayName ?? "Someone");
    await systemMessage(roomId, `🏆 ${names.join(" & ")} won the Ludo game!`, { kind: "LUDO", userId: s.winner });
    return s;
  }
  if (s.last && s.last.kind !== "roll") takeover.delete(roomId); // that turn is over
  const seated = await seatedIds(roomId);
  const players = s.players.map((p, i) => (i === s.turn && !p.auto && !seated.has(p.userId) ? { ...p, auto: true } : p));
  const fast = players[s.turn]!.auto || takeover.has(roomId);
  return save(roomId, { ...s, players, deadline: new Date(Date.now() + (fast ? AUTO_MS : turnMs(s))).toISOString() });
}

// Plays the current step for the server: an absent player, or one whose 15 seconds ran out.
const autoStep = (roomId: string, now: number) =>
  serial(roomId, async () => {
    const s = games.get(roomId);
    if (!s || s.phase !== "playing" || !s.deadline || Date.parse(s.deadline) > now) return;
    if (!s.players[s.turn]!.auto) takeover.add(roomId);
    await next(roomId, s.step === "roll" ? roll(s, dice(s), true) : move(s, autoToken(s), true));
  });

// The clock: anything past its deadline gets played. Exported so tests can run it with a chosen "now".
export async function tick(now = Date.now()) {
  for (const [roomId, s] of games) {
    if (s.phase === "playing" && s.deadline && Date.parse(s.deadline) <= now) await autoStep(roomId, now).catch(toSafeError);
  }
}

// On boot: pick up every room left in Ludo mode; running games get a fresh clock for the player on turn.
export async function runLudoLoop() {
  for (const r of await db.select({ id: rooms.id, ludo: rooms.ludo }).from(rooms).where(isNotNull(rooms.ludo))) {
    const s = r.ludo!;
    games.set(r.id, s.phase === "playing" ? { ...s, deadline: new Date(Date.now() + turnMs(s)).toISOString() } : s);
  }
  setInterval(() => tick().catch(toSafeError), 250);
}
