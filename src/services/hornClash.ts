import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { hornStats, rooms, users, type User } from "../db/schema";
import { emitToRoom, io, userChannel } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { forfeit, lobbyState, RuleError, send as sendAnimal, startMatch, tick as step, TICK_MS, wire, type HornState, type Player } from "../lib/horn";
import { assertMember, assertRoomAdmin, getRoom, getSeats, systemMessage } from "./rooms";

// Horn Clash, a free 2-player game, played two ways:
// - In a room (Horn Clash mode, switched on by the owner/admins): a seated person opens a challenge, the next seated
//   person to join accepts, and the match starts after a short countdown. Everyone in the room watches.
//   Leaving your seat forfeits.
// - Quick match (Games tab): the first two people waiting are paired. A player whose phone drops has 15 s to come back.
// Matches are keyed by room id or "q:<uuid>"; every watcher listens on `horn:<key>`. Results go to horn_stats.
//
// shortcut: matches live in memory with one in-process clock, so a restart ends running matches with no result and
// this is only correct with one server instance; move the clock to a shared scheduler before scaling out.

export const channel = (key: string) => `horn:${key}`;
export const sendSchema = z.object({ key: z.string().max(60), slot: z.number().int(), lane: z.number().int() });
export const keySchema = z.object({ key: z.string().max(60) });
const QUEUE_MS = 60_000;
const GRACE_MS = Number(process.env.HORN_GRACE_MS ?? 15_000);
const SEAT_CHECK_MS = 2000;

const matches = new Map<string, HornState>();
const roomKey = (key: string) => (key.startsWith("q:") ? null : key);
let waiting: { player: Player; timer: Timer } | null = null;
const graces = new Map<string, Timer>(); // `${key}:${userId}`

const view = (key: string, s: HornState | null) => ({ key, state: s && wire(s), serverNow: Date.now() });
const emit = (key: string, s: HornState | null) => io.to(channel(key)).emit("horn:state", view(key, s));

function rule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RuleError) throw new AppError("HORN_NOT_ALLOWED", 409, e.message);
    throw e;
  }
}

async function person(userId: string): Promise<Player> {
  const [u] = await db.select({ userId: users.id, displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId));
  return u!;
}

// Saves a new state, tells the watchers, and records the result once when a match ends.
function put(key: string, s: HornState) {
  const before = matches.get(key);
  matches.set(key, s);
  emit(key, s);
  if (s.phase === "finished" && before && before.phase !== "finished") void ended(key, s).catch(toSafeError);
}

const REASON = { POINTS: "", TIME: " on time", LEFT: " (the other player left)" } as const;
async function ended(key: string, s: HornState) {
  for (const p of s.players)
    await db
      .insert(hornStats)
      .values({ userId: p.userId, games: 1, wins: p.userId === s.winner ? 1 : 0 })
      .onConflictDoUpdate({ target: hornStats.userId, set: { games: sql`${hornStats.games} + 1`, wins: sql`${hornStats.wins} + ${p.userId === s.winner ? 1 : 0}`, updatedAt: sql`now()` } });
  const roomId = roomKey(key);
  if (roomId) {
    const w = s.players.find((p) => p.userId === s.winner);
    const score = `${s.score[0]}–${s.score[1]}`;
    await systemMessage(roomId, w ? `🐏 ${w.displayName ?? "Someone"} won Horn Clash ${score}${REASON[s.reason!]}!` : `🐏 Horn Clash ended in a draw (${score})`, { kind: "HORN", userId: s.winner });
  } else setTimeout(() => matches.get(key) === s && matches.delete(key), 60_000); // quick matches: room for the result screen
}

export async function winsOf(userId: string) {
  const [r] = await db.select({ wins: hornStats.wins, games: hornStats.games }).from(hornStats).where(eq(hornStats.userId, userId));
  return r ?? { wins: 0, games: 0 };
}

// ---------- room mode ----------

export async function setMode(actor: User, roomId: string, on: boolean) {
  await assertRoomAdmin(roomId, actor.id);
  const room = await getRoom(roomId);
  if (room.kind === "LIVE") throw new AppError("HORN_NOT_IN_LIVE", 400, "Horn Clash is for audio rooms");
  const busy: [unknown, string, string][] = [
    [room.ludo, "LUDO_ON", "Ludo"], [room.pool, "POOL_ON", "8 Ball Pool"], [room.chess, "CHESS_ON", "Chess"], [room.carrom, "CARROM_ON", "Carrom"],
    [room.wheel, "WHEEL_ON", "the Wheel"], [room.draw, "DRAW_ON", "Draw & Guess"], [room.mafia, "MAFIA_ON", "Mafia"], [room.karaoke, "KARAOKE_ON", "Karaoke"], [room.video, "VIDEO_ON", "Video mode"],
  ];
  const other = on && busy.find(([v]) => v);
  if (other) throw new AppError(other[1], 409, `Turn off ${other[2]} first`);
  if (room.horn === on) return { on };
  await db.update(rooms).set({ horn: on }).where(eq(rooms.id, roomId));
  if (on) put(roomId, lobbyState());
  else matches.delete(roomId), emit(roomId, null);
  emitToRoom(roomId, "room:horn", { roomId, on });
  await systemMessage(roomId, on ? `${actor.displayName} switched the room to Horn Clash. Take a seat and open a challenge!` : `${actor.displayName} turned Horn Clash off`, { kind: "HORN", userId: actor.id });
  return { on };
}

const seatedIds = async (roomId: string) => new Set((await getSeats(roomId)).flatMap((x) => (x.occupant?.userId ? [x.occupant.userId] : [])));

async function roomMatch(roomId: string) {
  let s = matches.get(roomId);
  if (!s && (await getRoom(roomId)).horn) put(roomId, (s = lobbyState())); // after a restart
  if (!s) throw new AppError("HORN_OFF", 409, "Horn Clash isn't on in this room");
  return s;
}

// Join the lobby: the first person opens the challenge, the second accepts and the match begins.
export async function join(user: User, roomId: string) {
  let s = await roomMatch(roomId);
  if (!(await seatedIds(roomId)).has(user.id)) throw new AppError("HORN_SEAT_REQUIRED", 403, "Take a seat to play");
  const me = await person(user.id);
  s = matches.get(roomId)!; // re-read after the awaits: no await from here, so this is atomic
  if (s.phase === "countdown" || s.phase === "playing") throw new AppError("HORN_IN_PROGRESS", 409, "A match is being played. Join the next one.");
  if (s.phase === "finished") s = lobbyState(s.v + 1);
  if (s.lobby.some((p) => p.userId === user.id)) return wire(s);
  const lobby = [...s.lobby, me];
  if (lobby.length < 2) {
    put(roomId, { ...s, v: s.v + 1, lobby });
    await systemMessage(roomId, `🐏 ${user.displayName} opened a Horn Clash challenge. Take a seat and join!`, { kind: "HORN", userId: user.id });
  } else put(roomId, startMatch(s, [lobby[0]!, lobby[1]!], Date.now()));
  return wire(matches.get(roomId)!);
}

// Before the match: withdraw the challenge. During it: give up (the other player wins).
export async function leave(user: User, roomId: string) {
  const s = await roomMatch(roomId);
  if (s.phase === "lobby") put(roomId, { ...s, v: s.v + 1, lobby: s.lobby.filter((p) => p.userId !== user.id) });
  else put(roomId, forfeit(s, user.id));
  return wire(matches.get(roomId)!);
}

// ---------- quick match ----------

export async function queue(user: User) {
  const me = await person(user.id);
  const live = [...matches].find(([, s]) => (s.phase === "countdown" || s.phase === "playing") && s.players.some((p) => p.userId === user.id));
  // Reopened the game mid quick match: put them back in it.
  if (live?.[0].startsWith("q:")) return { waiting: false, key: live[0] };
  if (live) throw new AppError("HORN_IN_MATCH", 409, "You're already in a match");
  if (!waiting || waiting.player.userId === user.id) {
    if (waiting) clearTimeout(waiting.timer);
    waiting = { player: me, timer: setTimeout(() => cancel(user.id, true), QUEUE_MS) };
    return { waiting: true };
  }
  const other = waiting;
  clearTimeout(other.timer);
  waiting = null;
  const key = `q:${crypto.randomUUID()}`;
  const players: [Player, Player] = Math.random() < 0.5 ? [other.player, me] : [me, other.player];
  put(key, startMatch(lobbyState(), players, Date.now()));
  for (const p of players) io.to(userChannel(p.userId)).emit("horn:matched", { key });
  return { waiting: false, key };
}

export function cancel(userId: string, timedOut = false) {
  if (waiting?.player.userId !== userId) return { cancelled: false };
  clearTimeout(waiting.timer);
  waiting = null;
  if (timedOut) io.to(userChannel(userId)).emit("horn:queue:timeout", {});
  return { cancelled: true };
}

// ---------- watching and playing ----------

// Room matches: anyone in the room. Quick matches: only their two players.
export async function watch(user: User, key: string) {
  const roomId = roomKey(key);
  if (roomId) {
    z.string().uuid().parse(roomId);
    await assertMember(roomId, user.id);
    await roomMatch(roomId);
  } else if (!matches.get(key)?.players.some((p) => p.userId === user.id)) throw new AppError("HORN_NO_MATCH", 404, "That match is over");
  graces.get(`${key}:${user.id}`) && (clearTimeout(graces.get(`${key}:${user.id}`)), graces.delete(`${key}:${user.id}`)); // back in time
  return { ...view(key, matches.get(key) ?? null), me: { userId: user.id, ...(await winsOf(user.id)) } };
}

export function send(user: User, input: z.infer<typeof sendSchema>) {
  const s = matches.get(input.key);
  if (!s) throw new AppError("HORN_NO_MATCH", 404, "That match is over");
  put(input.key, rule(() => sendAnimal(s, user.id, input.slot, input.lane, Date.now())));
  return { ok: true };
}

// A quick-match player's phone dropped: they lose unless they're back within GRACE_MS.
export function dropped(key: string, userId: string) {
  if (roomKey(key)) return; // rooms: leaving the seat decides
  const k = `${key}:${userId}`;
  clearTimeout(graces.get(k));
  graces.set(k, setTimeout(async () => {
    graces.delete(k);
    const still = (await io.in(channel(key)).fetchSockets()).some((s) => s.data.userId === userId);
    const s = matches.get(key);
    if (!still && s) put(key, forfeit(s, userId));
  }, GRACE_MS));
}

// ---------- the clock ----------

let lastSeatCheck = 0;
export async function tick(now = Date.now()) {
  for (const [key, s] of matches) if (s.phase === "countdown" || s.phase === "playing") put(key, step(s, now));
  if (now - lastSeatCheck < SEAT_CHECK_MS) return;
  lastSeatCheck = now;
  for (const [key, s] of matches) {
    const roomId = roomKey(key);
    if (!roomId || (s.phase !== "countdown" && s.phase !== "playing")) continue;
    const seated = await seatedIds(roomId);
    const gone = s.players.find((p) => !seated.has(p.userId));
    const cur = matches.get(key)!;
    if (gone && cur.phase !== "finished") put(key, forfeit(cur, gone.userId));
  }
}

export function runHornLoop() {
  return setInterval(() => tick().catch(toSafeError), TICK_MS);
}
