import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { raceGarages, rooms, users, type User } from "../db/schema";
import { emitToRoom, io } from "../io";
import { AppError, toSafeError } from "../lib/errors";
import { join as joinRace, leave as leaveRace, lobby, QUIET_MS, RuleError, start as startRace, tick as step, validCar, validColor, wire, type Input, type RaceState, type Racer } from "../lib/race";
import { CARS, DT, LEVEL_COST, MAX_LEVEL, PART_KEYS } from "../../public/games/race/physics.js";
import { assertMember, assertRoomAdmin, getRoom, getSeats, systemMessage } from "./rooms";

// Voya Racers, a free 3D car race in rooms (switched on by the owner/admins). Seated people join with the car they
// picked in their garage; a racer or an admin starts it. The server drives every car 20 times a second from each
// racer's buttons (lib/race.ts + the shared physics), so a changed app can't cheat; phones draw it and predict their
// own car. Finishing earns race points (never coins), spent in the garage on cars and part upgrades.
//
// shortcut: races live in memory with one in-process clock, so a restart ends running races with no result and this is
// only correct with one server instance; move the clock to a shared scheduler before scaling out.

export const channel = (key: string) => `race:${key}`;
export const keySchema = z.object({ key: z.string().uuid() });
export const inputSchema = z.object({ key: z.string().uuid(), steer: z.number().int().min(-1).max(1), gas: z.boolean().default(true), brake: z.boolean() }); // gas: pages opened before it had a button drove themselves
export const buySchema = z.object({ car: z.string().max(20) });
export const upgradeSchema = z.object({ car: z.string().max(20), part: z.enum(["engine", "tyres", "brakes", "body"]) });
export const pickSchema = z.object({ car: z.string().max(20), color: z.number().int() });

export const DAILY_CAP = 1000;
const TICK_MS = DT * 1000;
const SEAT_CHECK_MS = 2000;

const races = new Map<string, RaceState>(); // room id -> race
const inputs = new Map<string, Map<string, Input>>(); // room id -> racer -> latest buttons
const heard = new Map<string, Map<string, number>>(); // room id -> racer -> last input time

const view = (key: string, s: RaceState | null) => ({ key, state: s && wire(s), serverNow: Date.now() });
function put(key: string, s: RaceState) {
  const before = races.get(key);
  races.set(key, s);
  if (!before || before.v !== s.v) io.to(channel(key)).emit("race:state", view(key, s));
  else if (s.phase === "racing") io.to(channel(key)).emit("race:cars", { key, cars: wire(s).cars, serverNow: Date.now() });
  if (s.phase === "finished" && before && before.phase !== "finished") void ended(key, s).catch(toSafeError);
}

function rule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RuleError) throw new AppError("RACE_NOT_ALLOWED", 409, e.message);
    throw e;
  }
}

// ---------- garage ----------

const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10); // India day
type Garage = typeof raceGarages.$inferSelect;

async function row(userId: string, tx: Pick<typeof db, "select" | "insert"> = db, lock = false): Promise<Garage> {
  await tx.insert(raceGarages).values({ userId }).onConflictDoNothing();
  const q = tx.select().from(raceGarages).where(eq(raceGarages.userId, userId));
  const [g] = lock ? await q.for("update") : await q;
  return g!;
}

const garageView = (g: Garage) => ({ points: g.points, today: g.day === today() ? g.dayPoints : 0, dailyCap: DAILY_CAP, cars: g.cars, car: g.car, color: g.color, races: g.races, wins: g.wins });
export const garage = async (userId: string) => garageView(await row(userId));

export async function buyCar(user: User, input: z.infer<typeof buySchema>) {
  if (!validCar(input.car)) throw new AppError("RACE_BAD_CAR", 400, "That car doesn't exist");
  const price = (CARS as Record<string, { price: number }>)[input.car]!.price;
  return db.transaction(async (tx) => {
    const g = await row(user.id, tx, true);
    if (g.cars[input.car]) throw new AppError("RACE_OWNED", 409, "You already have this car");
    if (g.points < price) throw new AppError("RACE_POINTS_SHORT", 409, `You need ${price - g.points} more race points`);
    const [n] = await tx
      .update(raceGarages)
      .set({ points: g.points - price, cars: { ...g.cars, [input.car]: { engine: 0, tyres: 0, brakes: 0, body: 0 } }, car: input.car, updatedAt: sql`now()` })
      .where(eq(raceGarages.userId, user.id))
      .returning();
    return garageView(n!);
  });
}

export async function upgrade(user: User, input: z.infer<typeof upgradeSchema>) {
  return db.transaction(async (tx) => {
    const g = await row(user.id, tx, true);
    const parts = g.cars[input.car];
    if (!parts) throw new AppError("RACE_NOT_OWNED", 409, "Buy this car first");
    const level = parts[input.part] ?? 0;
    if (level >= MAX_LEVEL) throw new AppError("RACE_MAXED", 409, "That part is fully upgraded");
    const cost = LEVEL_COST[level]!;
    if (g.points < cost) throw new AppError("RACE_POINTS_SHORT", 409, `You need ${cost - g.points} more race points`);
    const [n] = await tx
      .update(raceGarages)
      .set({ points: g.points - cost, cars: { ...g.cars, [input.car]: { ...parts, [input.part]: level + 1 } }, updatedAt: sql`now()` })
      .where(eq(raceGarages.userId, user.id))
      .returning();
    return garageView(n!);
  });
}

export async function pick(user: User, input: z.infer<typeof pickSchema>) {
  if (!validColor(input.color)) throw new AppError("RACE_BAD_COLOR", 400, "Pick one of the colours");
  const g = await row(user.id);
  if (!g.cars[input.car]) throw new AppError("RACE_NOT_OWNED", 409, "Buy this car first");
  const [n] = await db.update(raceGarages).set({ car: input.car, color: input.color, updatedAt: sql`now()` }).where(eq(raceGarages.userId, user.id)).returning();
  // In a lobby: your new car shows straight away.
  for (const [key, s] of races) if (s.phase === "lobby" && s.racers.some((r) => r.userId === user.id)) put(key, rule(() => joinRace(s, { ...s.racers.find((r) => r.userId === user.id)!, car: n!.car, color: n!.color, levels: n!.cars[n!.car]! })));
  return garageView(n!);
}

// Race points for the finishers (capped at DAILY_CAP a day each), and races/wins for everyone in it.
async function award(s: RaceState) {
  const day = today();
  const got = new Map<string, number>();
  for (const r of s.results ?? []) {
    await db.transaction(async (tx) => {
      const g = await row(r.userId, tx, true);
      const used = g.day === day ? g.dayPoints : 0;
      const gain = Math.max(0, Math.min(r.points, DAILY_CAP - used));
      got.set(r.userId, gain);
      await tx
        .update(raceGarages)
        .set({ points: g.points + gain, dayPoints: used + gain, day, races: g.races + 1, wins: g.wins + (r.place === 1 && r.finished ? 1 : 0), updatedAt: sql`now()` })
        .where(eq(raceGarages.userId, r.userId));
    });
  }
  return got;
}

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;
async function ended(key: string, s: RaceState) {
  inputs.delete(key);
  heard.delete(key);
  const got = await award(s);
  // The results as paid (after the daily cap), if the race is still the one on screen.
  const cur = races.get(key);
  if (cur && cur.v === s.v && cur.results) put(key, { ...cur, v: cur.v + 1, results: cur.results.map((r) => ({ ...r, points: got.get(r.userId) ?? 0 })) });
  const w = s.results?.find((r) => r.place === 1 && r.finished);
  await systemMessage(key, w ? `🏁 ${w.displayName ?? "Someone"} won the race (${clock(w.timeMs!)})!` : "🏁 The race ended with nobody finishing", { kind: "RACE", userId: w?.userId ?? null });
}

// ---------- room mode ----------

export async function setMode(actor: User, roomId: string, on: boolean) {
  await assertRoomAdmin(roomId, actor.id);
  const room = await getRoom(roomId);
  if (room.kind === "LIVE") throw new AppError("RACE_NOT_IN_LIVE", 400, "Voya Racers is for audio rooms");
  const busy: [unknown, string, string][] = [
    [room.ludo, "LUDO_ON", "Ludo"], [room.pool, "POOL_ON", "8 Ball Pool"], [room.chess, "CHESS_ON", "Chess"], [room.carrom, "CARROM_ON", "Carrom"], [room.horn, "HORN_ON", "Horn Clash"],
    [room.wheel, "WHEEL_ON", "the Wheel"], [room.draw, "DRAW_ON", "Draw & Guess"], [room.mafia, "MAFIA_ON", "Mafia"], [room.karaoke, "KARAOKE_ON", "Karaoke"], [room.video, "VIDEO_ON", "Video mode"],
  ];
  const other = on && busy.find(([v]) => v);
  if (other) throw new AppError(other[1], 409, `Turn off ${other[2]} first`);
  if (room.race === on) return { on };
  await db.update(rooms).set({ race: on }).where(eq(rooms.id, roomId));
  if (on) put(roomId, lobby());
  else races.delete(roomId), inputs.delete(roomId), heard.delete(roomId), io.to(channel(roomId)).emit("race:state", view(roomId, null));
  emitToRoom(roomId, "room:race", { roomId, on });
  await systemMessage(roomId, on ? `${actor.displayName} switched the room to Voya Racers. Take a seat and join the race!` : `${actor.displayName} turned Voya Racers off`, { kind: "RACE", userId: actor.id });
  return { on };
}

const seatedIds = async (roomId: string) => new Set((await getSeats(roomId)).flatMap((x) => (x.occupant?.userId ? [x.occupant.userId] : [])));

async function roomRace(roomId: string) {
  let s = races.get(roomId);
  if (!s && (await getRoom(roomId)).race) put(roomId, (s = lobby())); // after a restart
  if (!s) throw new AppError("RACE_OFF", 409, "Voya Racers isn't on in this room");
  return s;
}

// Join with your garage's car (needs a seat). Joining again after changing car updates it.
export async function join(user: User, roomId: string) {
  await roomRace(roomId);
  if (!(await seatedIds(roomId)).has(user.id)) throw new AppError("RACE_SEAT_REQUIRED", 403, "Take a seat to race");
  const g = await row(user.id);
  const [u] = await db.select({ displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, user.id));
  const me: Racer = { userId: user.id, displayName: u?.displayName ?? null, avatarUrl: u?.avatarUrl ?? null, car: g.car, color: g.color, levels: g.cars[g.car] ?? {} };
  const s = races.get(roomId)!; // re-read after the awaits
  put(roomId, rule(() => joinRace(s, me)));
  return wire(races.get(roomId)!);
}

export async function leave(user: User, roomId: string) {
  const s = await roomRace(roomId);
  put(roomId, leaveRace(s, user.id));
  return wire(races.get(roomId)!);
}

// A racer or a room admin starts it.
export async function start(user: User, roomId: string) {
  const s = await roomRace(roomId);
  if (!s.racers.some((r) => r.userId === user.id)) await assertRoomAdmin(roomId, user.id);
  const next = rule(() => startRace(races.get(roomId)!, Date.now()));
  inputs.set(roomId, new Map());
  heard.set(roomId, new Map(next.racers.map((r) => [r.userId, next.startAt!])));
  put(roomId, next);
  await systemMessage(roomId, `🏁 The race is on! ${next.racers.map((r) => r.displayName ?? "Racer").join(", ")}`, { kind: "RACE", userId: user.id });
  return wire(next);
}

// ---------- watching and driving ----------

export async function watch(user: User, key: string) {
  await assertMember(key, user.id);
  await roomRace(key);
  const admin = await assertRoomAdmin(key, user.id).then(() => true, () => false); // shows Start; the server checks again
  return { ...view(key, races.get(key) ?? null), me: { userId: user.id, admin }, garage: await garage(user.id) };
}

// A racer's buttons (sent on every change and once a second as a heartbeat).
export function input(user: User, p: z.infer<typeof inputSchema>) {
  const s = races.get(p.key);
  if (!s || (s.phase !== "racing" && s.phase !== "countdown") || !s.racers.some((r) => r.userId === user.id)) return { ok: false };
  inputs.get(p.key)?.set(user.id, { steer: p.steer, gas: p.gas, brake: p.brake });
  heard.get(p.key)?.set(user.id, Date.now());
  return { ok: true };
}

// ---------- the clock ----------

let lastSeatCheck = 0;
const inRoom = (roomId: string, userId: string) => assertMember(roomId, userId).then(() => true, () => false);
export async function tick(now = Date.now()) {
  for (const [key, s] of races) {
    if (s.phase !== "countdown" && s.phase !== "racing") continue;
    const quiet = new Set([...(heard.get(key) ?? [])].filter(([, at]) => now - at > QUIET_MS).map(([id]) => id));
    put(key, step(s, now, inputs.get(key) ?? new Map(), s.phase === "racing" ? quiet : new Set()));
  }
  if (now - lastSeatCheck < SEAT_CHECK_MS) return;
  lastSeatCheck = now;
  // Racers must stay in the room, or they're out.
  for (const [key, s] of races) {
    if (s.phase !== "countdown" && s.phase !== "racing") continue;
    const gone: string[] = [];
    for (const r of s.racers) if (!(await inRoom(key, r.userId))) gone.push(r.userId);
    let cur = races.get(key)!;
    for (const id of gone) cur = leaveRace(cur, id);
    if (cur !== races.get(key)) put(key, cur);
  }
}

export function runRaceLoop() {
  return setInterval(() => tick().catch(toSafeError), TICK_MS);
}


// Tests only: the live races (to put cars over the line without driving 3 laps).
export const _races = races;
