import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { roomParticipants, rooms, songs, users, type User } from "../db/schema";
import { emitToRoom, io, roomChannel } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { add as addEntry, clap as addClaps, dropPerson, dropUnseated, giftCoins as addCoins, setScore, emptyState, finish as finishTurn, hasParts, joinDuet as joinEntry, playNext as playNextEntry, leaveDuet as leaveEntry, remove as removeEntry, RuleError, started as startTurn, timeout, type KaraokeState } from "../lib/karaoke";
import { assertMember, assertRoomAdmin, clearSeats, getRoom, getSeats, systemMessage, userSummary } from "./rooms";
import { getSong, recordSing, songLength } from "./songs";

// Karaoke mode for a room: owner/admins switch it on; seated people queue songs from the library and sing in turn. The
// singer's phone plays the backing track into their own mic stream, so everyone hears voice and music together; the
// phone also stamps the song position into the stream (Zego SEI) so listeners' lyrics follow what they hear. The state
// goes to the whole room on "karaoke:state" (nothing in it is secret) and is in the room snapshot.
//
// shortcut: state lives in memory (written through to rooms.karaoke) with one in-process clock, so this is only
// correct with one server instance; move the clock to a shared scheduler before scaling out.

export const entrySchema = z.object({ entryId: z.string().uuid() });
export const clapSchema = z.object({ entryId: z.string().uuid(), n: z.number().int().min(1).max(10) });
export const progressSchema = z.object({ entryId: z.string().uuid(), ms: z.number().int().min(0).max(3_600_000), playing: z.boolean(), score: z.number().min(0).max(100).optional() });

const games = new Map<string, KaraokeState>();
const queues = new Map<string, Promise<unknown>>();
function serial<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(roomId) ?? Promise.resolve()).then(fn, fn);
  queues.set(roomId, run.catch(() => {}));
  return run;
}

async function load(roomId: string) {
  if (games.has(roomId)) return games.get(roomId)!;
  const room = await getRoom(roomId);
  if (room.karaoke) games.set(roomId, room.karaoke);
  return room.karaoke;
}

async function save(roomId: string, s: KaraokeState | null) {
  const before = games.get(roomId)?.current?.id;
  // A new result card: how many were in the room when the song ended.
  if (s?.last && s.last.listeners === undefined && s.last.entryId !== games.get(roomId)?.last?.entryId) {
    const n = await listeners(roomId);
    s = { ...s, last: { ...s.last, listeners: n } };
  }
  await db.update(rooms).set({ karaoke: s }).where(eq(rooms.id, roomId));
  if (s) games.set(roomId, s);
  else games.delete(roomId);
  emitToRoom(roomId, "karaoke:state", { roomId, state: s });
  const c = s?.current;
  // Solo: the stage is the singer's alone; whoever else is on a seat (the last singer, anyone from before) steps off.
  if (s?.solo) await clearSeats(roomId, { fromSeat: 1, keep: [c?.userId, c?.partner?.userId].filter((x): x is string => !!x), by: "Solo", reason: "SOLO" }).catch(toSafeError);
  if (c && c.id !== before) await systemMessage(roomId, `🎤 Now singing: ${c.displayName ?? "Someone"}${c.partner ? ` & ${c.partner.displayName ?? "someone"}` : ""} · ${c.title}${c.artist ? ` (${c.artist})` : ""}`, { kind: "KARAOKE", userId: c.userId });
  return s;
}

const listeners = async (roomId: string) => {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(roomParticipants).where(and(eq(roomParticipants.roomId, roomId), isNull(roomParticipants.leftAt), eq(roomParticipants.presence, "CONNECTED")));
  return r?.n ?? 0;
};

const need = async (roomId: string) => {
  const s = await load(roomId);
  if (!s) throw new AppError("KARAOKE_OFF", 409, "Karaoke isn't on in this room");
  return s;
};

const seatedIds = async (roomId: string) => new Set((await getSeats(roomId)).flatMap((x) => (x.occupant?.userId ? [x.occupant.userId] : [])));
const isAdmin = (roomId: string, userId: string) => assertRoomAdmin(roomId, userId).then(() => true, () => false);

function rule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RuleError) throw new AppError("KARAOKE_NOT_ALLOWED", 409, e.message);
    throw e;
  }
}

// `solo`: Solo mode, the same queue with one stage (see save).
export async function setMode(actor: User, roomId: string, on: boolean, solo = false) {
  await assertRoomAdmin(roomId, actor.id);
  const room = await getRoom(roomId);
  if (on && solo && room.kind === "LIVE") throw new AppError("NOT_FOR_LIVE", 400, "Solo mode is for audio rooms");
  if (on && room.horn) throw new AppError("HORN_ON", 409, "Turn off Horn Clash first");
  if (on && room.race) throw new AppError("RACE_ON", 409, "Turn off Voya Racers first");
  if (on && room.ludo) throw new AppError("LUDO_ON", 409, "Turn off Ludo first");
  if (on && room.carrom) throw new AppError("CARROM_ON", 409, "Turn off Carrom first");
  if (on && room.wheel) throw new AppError("WHEEL_ON", 409, "Turn off the Wheel first");
  if (on && room.chess) throw new AppError("CHESS_ON", 409, "Turn off Chess first");
  if (on && room.pool) throw new AppError("POOL_ON", 409, "Turn off 8 Ball Pool first");
  if (on && room.draw) throw new AppError("DRAW_ON", 409, "Turn off Draw & Guess first");
  if (on && room.mafia) throw new AppError("MAFIA_ON", 409, "Turn off Mafia first");
  if (on && room.video) throw new AppError("VIDEO_ON", 409, "Turn off Video mode first");
  const changed = await serial(roomId, async () => {
    const cur = await load(roomId);
    if (!!cur === on && (!on || !!cur!.solo === solo)) return false;
    await save(roomId, on ? { ...(cur ?? emptyState()), v: (cur?.v ?? 0) + 1, solo, last: null, board: [] } : null); // a fresh night's board
    return true;
  });
  const name = solo ? "Solo" : "Karaoke";
  if (changed) await systemMessage(roomId, on ? `${actor.displayName} switched the room to ${name}. ${solo ? "Pick a song to take the stage!" : "Take a seat and pick a song!"}` : `${actor.displayName} turned ${name} off`, { kind: "KARAOKE", userId: actor.id });
  return { on, solo: on && solo };
}

const person = async (userId: string) => {
  const [p] = await db.select({ userId: userSummary.userId, displayName: userSummary.displayName, avatarUrl: userSummary.avatarUrl }).from(users).where(eq(users.id, userId));
  return p!;
};

// Queue a song from the library: anyone in the room (a seat is needed only when the turn comes). `duet`: leave a spot
// open for a partner to sing part B (duet songs only).
export async function queueSong(user: User, roomId: string, songId: string, duet = false) {
  await assertMember(roomId, user.id);
  const song = await getSong(songId);
  if (duet && !hasParts(song.lyrics)) throw new AppError("NOT_A_DUET", 400, "This song has no duet parts");
  const me = await person(user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    const entry = { ...me, id: randomUUID(), songId: song.id, title: song.title, artist: song.artist, cover: song.cover ? `/v1/uploads/${song.cover}` : null, durationMs: songLength(song), duet, partner: null };
    return save(roomId, rule(() => addEntry(s, entry, Date.now())));
  });
}

// The singer's phone has the track playing: count the play and start the turn's clock.
export const started = (user: User, roomId: string, entryId: string) =>
  serial(roomId, async () => {
    const s = await need(roomId);
    const n = rule(() => startTurn(s, user.id, entryId, Date.now()));
    if (n === s) return s;
    await db.update(songs).set({ plays: sql`${songs.plays} + 1` }).where(eq(songs.id, n.current!.songId));
    await recordSing([n.current!.userId, ...(n.current!.partner ? [n.current!.partner.userId] : [])], n.current!.songId).catch(toSafeError); // their Recents
    return save(roomId, n);
  });

// "done": the song ended on the singer's phone. "skip": the singer or a room admin stops it early.
export async function finish(user: User, roomId: string, entryId: string) {
  const force = await isAdmin(roomId, user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    const n = rule(() => finishTurn(s, user.id, entryId, Date.now(), force));
    return n === s ? s : save(roomId, n);
  });
}

export async function remove(user: User, roomId: string, entryId: string) {
  const force = await isAdmin(roomId, user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    const n = rule(() => removeEntry(s, user.id, entryId, force));
    return n === s ? s : save(roomId, n);
  });
}

// Someone left the room (services/afterLeave.ts).
export const left = (roomId: string, userId: string) =>
  serial(roomId, async () => {
    const s = await load(roomId);
    const n = s && dropPerson(s, userId, Date.now());
    if (n && n !== s) await save(roomId, n);
  });

// Owner/admins: move someone's waiting song to the front of the queue.
export async function playNext(user: User, roomId: string, entryId: string) {
  await assertRoomAdmin(roomId, user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    const n = rule(() => playNextEntry(s, entryId));
    return n === s ? s : save(roomId, n);
  });
}

// Room duets: take the open partner spot, or give it up (the partner, the singer, or a room admin).
export async function joinDuet(user: User, roomId: string, entryId: string) {
  await assertMember(roomId, user.id);
  const me = await person(user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    return save(roomId, rule(() => joinEntry(s, entryId, me)));
  });
}

export async function leaveDuet(user: User, roomId: string, entryId: string) {
  const force = await isAdmin(roomId, user.id);
  return serial(roomId, async () => {
    const s = await need(roomId);
    const n = rule(() => leaveEntry(s, entryId, user.id, force));
    return n === s ? s : save(roomId, n);
  });
}

// The singer's song position, passed straight on (never stored): the lyrics' fallback clock for phones that don't get
// the in-stream position.
export async function progress(user: User, roomId: string, p: z.infer<typeof progressSchema>) {
  const c = games.get(roomId)?.current;
  if (!c || c.id !== p.entryId || c.userId !== user.id) return null; // stale: quietly ignored
  if (p.score !== undefined) games.set(roomId, setScore(games.get(roomId)!, p.entryId, p.score)); // kept for the result card
  io.to(roomChannel(roomId)).volatile.emit("karaoke:progress", { roomId, ...p });
  return null;
}

// Solo: a listener's claps (taps batched by the phone). Kept in memory and stored with the next change; everyone gets
// the new total at once on a light event. Anonymous on purpose: hidden-identity users clap too.
export async function clap(user: User, roomId: string, p: z.infer<typeof clapSchema>) {
  rateLimit(`clap:${user.id}`, 10, 2_000);
  const s = games.get(roomId);
  if (!s?.solo) return null;
  await assertMember(roomId, user.id);
  const n = addClaps(s, p.entryId, p.n);
  if (n === s) return null;
  games.set(roomId, n);
  io.to(roomChannel(roomId)).volatile.emit("karaoke:clap", { roomId, entryId: p.entryId, n: p.n, claps: n.current!.claps });
  return null;
}

// Solo: gift coins for whoever is singing count on their song's card and the night's board. Never fails a gift.
export const giftCoins = (roomId: string, recipientId: string, coins: number) =>
  serial(roomId, async () => {
    const s = games.get(roomId);
    if (!s) return;
    const n = addCoins(s, recipientId, coins);
    if (n !== s) await save(roomId, n);
  }).catch(toSafeError);

// ---------- the clock ----------

const check = (roomId: string, now: number, seats: boolean) =>
  serial(roomId, async () => {
    const s = games.get(roomId);
    if (!s) return;
    let n = timeout(s, now);
    if (seats && n.current?.startedAt) n = dropUnseated(n, await seatedIds(roomId), now);
    if (n !== s) await save(roomId, n);
  });

let ticks = 0;
export async function tick(now = Date.now()) {
  const seats = ++ticks % 6 === 0; // seats every 3 s: a database read, the deadline is free
  for (const [roomId, s] of games) {
    if (s.current && ((seats && s.current.startedAt) || Date.parse(s.current.deadline) <= now)) await check(roomId, now, seats).catch(toSafeError);
  }
}

// On boot: every room left in Karaoke mode; a song in progress gets a fresh chance to start (the phones reconnect).
export async function runKaraokeLoop() {
  for (const r of await db.select({ id: rooms.id, karaoke: rooms.karaoke }).from(rooms).where(isNotNull(rooms.karaoke))) {
    const s = r.karaoke!;
    games.set(r.id, s.current ? { ...s, current: { ...s.current, deadline: new Date(Date.now() + s.current.durationMs + 120_000).toISOString() } } : s);
  }
  setInterval(() => tick().catch(toSafeError), 500);
}
