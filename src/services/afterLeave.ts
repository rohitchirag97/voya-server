import { and, eq, isNotNull, or } from "drizzle-orm";
import { db } from "../db";
import { rooms, type User } from "../db/schema";
import { toSafeError } from "../lib/errors";
import * as carrom from "./carrom";
import * as chess from "./chess";
import * as draw from "./draw";
import * as horn from "./hornClash";
import * as karaoke from "./karaoke";
import * as ludo from "./ludo";
import * as mafia from "./mafia";
import * as pool from "./pool";
import * as race from "./race";
import * as video from "./video";
import * as wheel from "./wheel";
import { getRoom } from "./rooms";

// Someone left or was removed: what they were playing stops with them, and an empty room switches everything off.
// (Room music needs nothing here: it plays from the phone of whoever started it.)

const modes = { ludo, pool, draw, mafia, chess, wheel, carrom, horn, race, video, karaoke };

export async function afterLeave(roomId: string, userId: string) {
  const room = await getRoom(roomId);
  if (room.video) await video.left(roomId, userId).catch(toSafeError);
  if (room.karaoke) await karaoke.left(roomId, userId).catch(toSafeError);
  await closeIfEmpty(roomId);
}

// Nobody is in: whatever mode is on goes off, so nothing runs for an empty room. The room itself, its settings and its
// level stay; whoever comes in next finds it fresh. Goes through each mode's own off switch (it refunds an open wheel round).
export async function closeIfEmpty(roomId: string) {
  const room = await getRoom(roomId);
  if (room.listenerCount > 0 || room.status !== "LIVE" || room.kind === "LIVE") return;
  const actor = { id: room.hostUserId, displayName: "Everyone left, so VoyaLive" } as User; // reads "... turned Ludo off" in the chat
  for (const [key, mode] of Object.entries(modes)) {
    if (!room[key as keyof typeof modes]) continue;
    if (key === "wheel" && room.wheel?.phase === "spinning") continue; // the winner is paid first; the sweep closes it after
    await mode.setMode(actor, roomId, false).catch(toSafeError);
  }
}

// Every minute (runPresenceSweep): empty rooms with something still on, e.g. a wheel that was spinning or a restart.
export async function closeEmptyRooms() {
  const on = or(...[rooms.ludo, rooms.pool, rooms.draw, rooms.mafia, rooms.chess, rooms.wheel, rooms.carrom, rooms.video, rooms.karaoke].map((c) => isNotNull(c)), eq(rooms.horn, true), eq(rooms.race, true));
  const empty = await db.select({ id: rooms.id }).from(rooms).where(and(eq(rooms.status, "LIVE"), eq(rooms.kind, "AUDIO"), eq(rooms.listenerCount, 0), on));
  for (const { id } of empty) await closeIfEmpty(id).catch(toSafeError);
}
