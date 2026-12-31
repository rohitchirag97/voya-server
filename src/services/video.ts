import { eq } from "drizzle-orm";
import { db } from "../db";
import { rooms, type User, type VideoItem, type VideoState } from "../db/schema";
import { emitToRoom } from "../io";
import { AppError } from "../lib/errors";
import { assertMember, assertRoomAdmin, getRoom, lockRoom, systemMessage } from "./rooms";

// Video mode for a room: a shared YouTube player under the seat row (like the Ludo board). The owner/admins switch it on,
// pick a video in the app's YouTube browser and pause/resume; everyone watches in sync. Phones work out the current position from `position`,
// `playing` and `at` (see VideoState), so the server sends nothing while a video simply plays.

// A YouTube video id (what the app's YouTube browser hands over when an admin picks a video).
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

// Its title, which also proves the video exists and is public (YouTube's oEmbed answers 401/404 otherwise).
async function videoTitle(id: string) {
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, {
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (!res) throw new AppError("VIDEO_CHECK_FAILED", 503, "Couldn't reach YouTube. Try again");
  if (!res.ok) throw new AppError("VIDEO_NOT_FOUND", 400, "That video is private, removed or can't be played here");
  const body = (await res.json().catch(() => null)) as { title?: unknown } | null;
  return typeof body?.title === "string" ? body.title.slice(0, 200) : "YouTube video";
}

async function save(roomId: string, video: VideoState | null) {
  await db.update(rooms).set({ video }).where(eq(rooms.id, roomId));
  emitToRoom(roomId, "room:video", { roomId, video });
  return { video };
}

async function current(roomId: string) {
  const room = await getRoom(roomId);
  if (!room.video) throw new AppError("VIDEO_OFF", 409, "Video mode isn't on in this room");
  return room.video;
}

export const QUEUE_MAX = 5;

// Read-change-write of the room's video under the room row lock: every phone reports "ended" at once, and admins may
// queue at the same moment, so changes must not trample each other. fn returns null for "nothing to change".
async function change(roomId: string, fn: (v: VideoState) => VideoState | null) {
  const [video, changed] = await db.transaction(async (tx) => {
    const room = await lockRoom(tx, roomId);
    if (!room.video) throw new AppError("VIDEO_OFF", 409, "Video mode isn't on in this room");
    const next = fn(room.video);
    if (next) await tx.update(rooms).set({ video: next }).where(eq(rooms.id, roomId));
    return [next ?? room.video, !!next] as const;
  });
  if (changed) emitToRoom(roomId, "room:video", { roomId, video });
  return { video };
}
const startItem = (v: VideoState, item: VideoItem): VideoState => ({ ...v, videoId: item.videoId, title: item.title, duration: item.duration ?? 0, position: 0, playing: true, at: new Date().toISOString(), by: item.by });

// Where the video is right now, in seconds.
const positionNow = (v: VideoState) => v.position + (v.playing ? Math.max(0, Date.now() - Date.parse(v.at)) / 1000 : 0);

export async function setMode(actor: User, roomId: string, on: boolean) {
  await assertRoomAdmin(roomId, actor.id);
  const room = await getRoom(roomId);
  if (room.kind === "LIVE") throw new AppError("VIDEO_NOT_IN_LIVE", 400, "Video mode is for audio rooms");
  if (!!room.video === on) return { video: room.video };
  if (on && room.horn) throw new AppError("HORN_ON", 409, "Turn off Horn Clash first");
  if (on && room.race) throw new AppError("RACE_ON", 409, "Turn off Voya Racers first");
  if (on && room.ludo) throw new AppError("LUDO_ON", 409, "Turn off Ludo first");
  if (on && room.carrom) throw new AppError("CARROM_ON", 409, "Turn off Carrom first");
  if (on && room.wheel) throw new AppError("WHEEL_ON", 409, "Turn off the Wheel first");
  if (on && room.chess) throw new AppError("CHESS_ON", 409, "Turn off Chess first");
  if (on && room.karaoke) throw new AppError("KARAOKE_ON", 409, "Turn off Karaoke first");
  if (on && room.mafia) throw new AppError("MAFIA_ON", 409, "Turn off Mafia first");
  if (on && room.draw) throw new AppError("DRAW_ON", 409, "Turn off Draw & Guess first");
  if (on && room.pool) throw new AppError("POOL_ON", 409, "Turn off 8 Ball Pool first");
  const result = await save(roomId, on ? { videoId: null, title: null, position: 0, playing: false, at: new Date().toISOString() } : null);
  await systemMessage(roomId, on ? `${actor.displayName} switched the room to Video mode` : `${actor.displayName} turned Video mode off`, { kind: "VIDEO", userId: actor.id });
  return result;
}

// Plays a YouTube video from the start, for everyone (the queue and loop setting stay).
export async function play(actor: User, roomId: string, videoId: string, duration?: number) {
  await assertRoomAdmin(roomId, actor.id);
  await current(roomId);
  const title = await videoTitle(videoId);
  const result = await change(roomId, (v) => startItem(v, { videoId, title, duration, by: actor.id }));
  await systemMessage(roomId, `${actor.displayName} is playing "${title}"`, { kind: "VIDEO", userId: actor.id });
  return result;
}

// Pause or resume where it is; `position` (seconds) jumps there instead.
export async function control(actor: User, roomId: string, playing: boolean, position?: number) {
  await assertRoomAdmin(roomId, actor.id);
  const v = await current(roomId);
  if (!v.videoId) throw new AppError("NO_VIDEO", 409, "Pick a video first");
  return save(roomId, { ...v, playing, position: position ?? positionNow(v), at: new Date().toISOString() });
}

// Adds a video to play after the current one (up to QUEUE_MAX waiting); with nothing playing yet it starts right away.
export async function enqueue(actor: User, roomId: string, videoId: string, duration?: number) {
  await assertRoomAdmin(roomId, actor.id);
  await current(roomId);
  const title = await videoTitle(videoId);
  const result = await change(roomId, (v) => {
    if (!v.videoId) return startItem(v, { videoId, title, duration, by: actor.id });
    if ((v.queue ?? []).length >= QUEUE_MAX) throw new AppError("QUEUE_FULL", 409, `The queue already has ${QUEUE_MAX} videos`);
    return { ...v, queue: [...(v.queue ?? []), { videoId, title, duration, by: actor.id }] };
  });
  await systemMessage(roomId, `${actor.displayName} queued "${title}"`, { kind: "VIDEO", userId: actor.id });
  return result;
}

export async function unqueue(actor: User, roomId: string, index: number) {
  await assertRoomAdmin(roomId, actor.id);
  return change(roomId, (v) => (v.queue?.[index] ? { ...v, queue: v.queue.filter((_, i) => i !== index) } : null));
}

// The owner moves a waiting video to the front, to play next.
export async function promote(actor: User, roomId: string, index: number) {
  if ((await getRoom(roomId)).hostUserId !== actor.id) throw new AppError("OWNER_ONLY", 403, "Only the room owner can reorder the queue");
  return change(roomId, (v) => {
    const item = v.queue?.[index];
    return item && index > 0 ? { ...v, queue: [item, ...v.queue!.filter((_, i) => i !== index)] } : null;
  });
}

// Someone left: their waiting videos go, and the one they were playing stops (the next one waiting plays, if any).
export const left = (roomId: string, userId: string) =>
  change(roomId, (v) => {
    const queue = (v.queue ?? []).filter((q) => q.by !== userId);
    if (v.videoId && v.by === userId) {
      const [head, ...rest] = queue;
      if (head) return { ...startItem(v, head), queue: rest };
      return { ...v, videoId: null, title: null, duration: 0, position: 0, playing: false, at: new Date().toISOString(), by: undefined, queue };
    }
    return queue.length === (v.queue ?? []).length ? null : { ...v, queue };
  });

export async function setLoop(actor: User, roomId: string, loop: boolean) {
  await assertRoomAdmin(roomId, actor.id);
  return change(roomId, (v) => (!!v.loop === loop ? null : { ...v, loop }));
}

// `videoId` ended (any member's phone reports it) or an admin skips it: the next queued video plays; with none, it
// starts again when looping, else stops at the start. Only the first report per play counts: the rest name a video
// that's no longer on, or arrive before this play could have ended.
export async function next(actor: User, roomId: string, videoId: string) {
  const admin = await assertRoomAdmin(roomId, actor.id).then(() => true, () => false);
  if (!admin) await assertMember(roomId, actor.id);
  return change(roomId, (v) => {
    if (v.videoId !== videoId) return null;
    if (!admin && (!v.playing || positionNow(v) < (v.duration ? v.duration - 3 : 5))) return null;
    const [head, ...rest] = v.queue ?? [];
    if (head) return { ...startItem(v, head), queue: rest };
    return { ...v, position: 0, playing: !!v.loop, at: new Date().toISOString() };
  });
}
