import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { hornStats, rooms, users, type User } from "../db/schema";
import { emitToRoom, io } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { forfeit, give, joinTeam, leaveTeam, lobbyState, roleOf, RuleError, send as sendAnimal, startMatch, tick as step, TICK_MS, wire, type HornState, type Player, type Side } from "../lib/horn";
import { newBoard, swap as playSwap, SwapError, type Board } from "../lib/match3";
import { assertMember, assertRoomAdmin, getRoom, getSeats, systemMessage } from "./rooms";

// Horn Clash, a free team game in rooms (switched on by the owner/admins). Two teams, Rams and Bulls: a leader on a
// seat and up to 4 members from anywhere in the room. Members play match-3 on their own boards; every line they clear
// puts an animal in their leader's queue, and the leader sends them down the lanes. A leader or an admin starts the
// match once both teams have a leader and a member. Everyone in the room watches. A leader leaving their seat loses
// the match for their team; a member leaving the room just leaves.
// The server keeps every member's board and plays every swap (lib/match3.ts), so a changed app can't cheat.
//
// shortcut: matches live in memory with one in-process clock, so a restart ends running matches with no result and
// this is only correct with one server instance; move the clock to a shared scheduler before scaling out.

export const channel = (key: string) => `horn:${key}`;
export const sendSchema = z.object({ key: z.string().uuid(), slot: z.number().int(), lane: z.number().int() });
export const swapSchema = z.object({ key: z.string().uuid(), a: z.number().int(), b: z.number().int() });
export const keySchema = z.object({ key: z.string().uuid() });
export const joinSchema = z.object({ side: z.union([z.literal(0), z.literal(1)]), leader: z.boolean() });
const SEAT_CHECK_MS = 2000;
const SWAP_GAP_MS = 250; // quicker than a person can swap: stops a script from grinding the board

const matches = new Map<string, HornState>(); // room id -> match
const boards = new Map<string, Board>(); // `${roomId}:${userId}` -> a member's board, this match
const lastSwap = new Map<string, number>();

const view = (key: string, s: HornState | null) => ({ key, state: s && wire(s), serverNow: Date.now() });
const emit = (key: string, s: HornState | null) => io.to(channel(key)).emit("horn:state", view(key, s));

function rule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RuleError || e instanceof SwapError) throw new AppError("HORN_NOT_ALLOWED", 409, e.message);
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

const TEAM = ["Rams", "Bulls"] as const;
const REASON = { POINTS: "", TIME: " on time", LEFT: " (the other leader left)" } as const;
async function ended(key: string, s: HornState) {
  for (const k of [...boards.keys()]) if (k.startsWith(`${key}:`)) boards.delete(k);
  for (const side of [0, 1] as const)
    for (const p of [s.teams[side].leader, ...s.teams[side].members]) {
      if (!p) continue;
      const won = s.winner === side ? 1 : 0;
      await db
        .insert(hornStats)
        .values({ userId: p.userId, games: 1, wins: won })
        .onConflictDoUpdate({ target: hornStats.userId, set: { games: sql`${hornStats.games} + 1`, wins: sql`${hornStats.wins} + ${won}`, updatedAt: sql`now()` } });
    }
  const score = `${s.score[0]}–${s.score[1]}`;
  const w = s.winner === null ? null : s.teams[s.winner].leader;
  await systemMessage(
    key,
    s.winner === null ? `🐏 Horn Clash ended in a draw (${score})` : `🐏 Team ${TEAM[s.winner]} (${w?.displayName ?? "leader"}) won Horn Clash ${score}${REASON[s.reason!]}!`,
    { kind: "HORN", userId: w?.userId ?? null },
  );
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
  await systemMessage(roomId, on ? `${actor.displayName} switched the room to Horn Clash. Pick a team: lead it from a seat, or play match-3 for your leader!` : `${actor.displayName} turned Horn Clash off`, { kind: "HORN", userId: actor.id });
  return { on };
}

const seatedIds = async (roomId: string) => new Set((await getSeats(roomId)).flatMap((x) => (x.occupant?.userId ? [x.occupant.userId] : [])));

async function roomMatch(roomId: string) {
  let s = matches.get(roomId);
  if (!s && (await getRoom(roomId)).horn) put(roomId, (s = lobbyState())); // after a restart
  if (!s) throw new AppError("HORN_OFF", 409, "Horn Clash isn't on in this room");
  return s;
}

// Take a leader spot (needs a seat) or a member spot (anyone in the room), before the match. After a match, the
// first join opens the next lobby with the same teams.
export async function join(user: User, roomId: string, side: Side, leader: boolean) {
  await roomMatch(roomId);
  if (leader && !(await seatedIds(roomId)).has(user.id)) throw new AppError("HORN_SEAT_REQUIRED", 403, "Take a seat to lead a team");
  await assertMember(roomId, user.id);
  const me = await person(user.id);
  let s = matches.get(roomId)!; // re-read after the awaits: no await from here, so this is atomic
  if (s.phase === "finished") s = lobbyState(s.v + 1, s.teams);
  put(roomId, rule(() => joinTeam(s, me, side, leader)));
  return wire(matches.get(roomId)!);
}

// Before the match: leave your team. During it: a leader gives up (their team loses), a member just leaves.
export async function leave(user: User, roomId: string) {
  const s = await roomMatch(roomId);
  const r = roleOf(s, user.id);
  if (!r) return wire(s);
  if (s.phase !== "lobby" && s.phase !== "finished" && r.leader) put(roomId, forfeit(s, user.id));
  else put(roomId, leaveTeam(s, user.id)), boards.delete(`${roomId}:${user.id}`);
  return wire(matches.get(roomId)!);
}

// A team's leader or a room admin starts it once both teams have a leader and a member. Every member gets a board.
export async function start(user: User, roomId: string) {
  const s = await roomMatch(roomId);
  if (!roleOf(s, user.id)?.leader) await assertRoomAdmin(roomId, user.id);
  const cur = matches.get(roomId)!;
  const next = rule(() => startMatch(cur, Date.now()));
  for (const t of next.teams) for (const m of t.members) boards.set(`${roomId}:${m.userId}`, newBoard());
  put(roomId, next);
  const names = (side: 0 | 1) => [next.teams[side].leader!, ...next.teams[side].members].map((p) => p.displayName ?? "Player").join(", ");
  await systemMessage(roomId, `🐏 Horn Clash started! Rams: ${names(0)} vs Bulls: ${names(1)}`, { kind: "HORN", userId: user.id });
  return wire(next);
}

// ---------- watching and playing ----------

// Anyone in the room. A member also gets their board.
export async function watch(user: User, key: string) {
  await assertMember(key, user.id);
  await roomMatch(key);
  const admin = await assertRoomAdmin(key, user.id).then(() => true, () => false); // shows Start; the server checks again
  return { ...view(key, matches.get(key) ?? null), me: { userId: user.id, admin, ...(await winsOf(user.id)) }, board: boards.get(`${key}:${user.id}`) ?? null };
}

export function send(user: User, input: z.infer<typeof sendSchema>) {
  const s = matches.get(input.key);
  if (!s) throw new AppError("HORN_NO_MATCH", 404, "That match is over");
  put(input.key, rule(() => sendAnimal(s, user.id, input.slot, input.lane, Date.now())));
  return { ok: true };
}

// A member swaps two tiles: the server plays it, the animals go to their leader, and the phone gets every step to
// animate (and the board to keep).
export function swap(user: User, input: z.infer<typeof swapSchema>) {
  const s = matches.get(input.key);
  const k = `${input.key}:${user.id}`;
  const b = boards.get(k);
  if (!s || s.phase !== "playing" || !b) throw new AppError("HORN_NOT_ALLOWED", 409, s?.phase === "countdown" ? "Get ready…" : "You're not playing in this match");
  const now = Date.now();
  if (now - (lastSwap.get(k) ?? 0) < SWAP_GAP_MS) throw new AppError("HORN_NOT_ALLOWED", 409, "Too fast");
  const r = rule(() => playSwap(b, input.a, input.b));
  lastSwap.set(k, now);
  boards.set(k, r.board);
  const before = s.teams[roleOf(s, user.id)!.side].queue.length;
  const next = give(s, user.id, r.made);
  put(input.key, next);
  const kept = next.teams[roleOf(next, user.id)!.side].queue.length - before;
  return { steps: r.steps, made: r.made, kept, board: r.board };
}

// ---------- the clock ----------

let lastSeatCheck = 0;
const inRoom = (roomId: string, userId: string) => assertMember(roomId, userId).then(() => true, () => false);
export async function tick(now = Date.now()) {
  for (const [key, s] of matches) if (s.phase === "countdown" || s.phase === "playing") put(key, step(s, now));
  if (now - lastSeatCheck < SEAT_CHECK_MS) return;
  lastSeatCheck = now;
  // Leaders must keep their seat (or their team loses); members must stay in the room (or they're out of the team).
  for (const [key, s] of matches) {
    if (s.phase !== "countdown" && s.phase !== "playing") continue;
    const seated = await seatedIds(key);
    const leaderGone = s.teams.map((t) => t.leader).find((p) => p && !seated.has(p.userId));
    const membersGone: string[] = [];
    for (const t of s.teams) for (const m of t.members) if (!(await inRoom(key, m.userId))) membersGone.push(m.userId);
    let cur = matches.get(key)!;
    if (cur.phase === "finished") continue;
    for (const id of membersGone) (cur = leaveTeam(cur, id)), boards.delete(`${key}:${id}`);
    if (leaderGone) cur = forfeit(cur, leaderGone.userId);
    if (cur !== matches.get(key)) put(key, cur);
  }
}

export function runHornLoop() {
  return setInterval(() => tick().catch(toSafeError), TICK_MS);
}
