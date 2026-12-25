import { and, asc, desc, eq, ilike, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "../db";
import { songFavorites, songs, songSings, users, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { hasParts, lrcTimes } from "../lib/karaoke";
import { store, storeAudio } from "../routes/posts";
import { freeSongsOn } from "./flags";
import { can } from "./roles";

// The karaoke song library: staff upload songs in the admin panel, song uploaders (and everyone, while the Free song
// upload switch is on) on the website's Add songs page; everyone in a Karaoke room searches and queues them.
const file = (name: string | null) => (name ? `/v1/uploads/${name}` : null);
export const songLength = (s: { durationMs: number | null; lyrics: string }) => s.durationMs ?? (lrcTimes(s.lyrics).at(-1) ?? 0) + 15_000;
const card = (s: typeof songs.$inferSelect) => ({ songId: s.id, title: s.title, artist: s.artist, cover: file(s.cover), durationMs: songLength(s), hasOriginal: !!s.original, duet: hasParts(s.lyrics), genres: s.genres, voice: s.voice });

// Song tags, set by the uploader on the website and by staff in the panel. Order = the Songs tab's section order;
// untagged songs show under "Other".
export const GENRES = ["Bollywood", "Romantic", "Sad", "Party", "Old Classics", "Punjabi", "Devotional", "Ghazal", "Indie / Pop", "English", "Regional", "Other"] as const;
export const VOICES = ["male", "female", "duet"] as const;

// Search by title or artist; no query = the most sung. `list`: the person's Recents (newest first) or Favorites
// (newest starred first) instead, still filtered by the query. Every song says whether they starred it.
export type SongList = "all" | "recent" | "favorites";
// The search box also matches a genre or a voice word ("female", "punjabi"); genre/voice narrow it further. A song
// can be in several genres; "Other" also finds untagged songs.
export async function search(q: string, userId: string, list: SongList = "all", f: { genre?: string; voice?: string; offset?: number } = {}) {
  const word = q.toLowerCase();
  const like = and(
    q ? or(ilike(songs.title, `%${q}%`), ilike(songs.artist, `%${q}%`), sql`array_to_string(${songs.genres}, ' ') ilike ${`%${q}%`}`, (VOICES as readonly string[]).includes(word) ? eq(songs.voice, word) : undefined) : undefined,
    f.genre === "Other" ? sql`(${songs.genres} = '{}' or 'Other' = any(${songs.genres}))` : f.genre ? sql`${f.genre} = any(${songs.genres})` : undefined,
    f.voice ? eq(songs.voice, f.voice) : undefined,
  );
  const fav = sql<boolean>`exists(select 1 from ${songFavorites} f where f.song_id = ${songs.id} and f.user_id = ${userId})`;
  const base = db.select({ s: songs, fav }).from(songs);
  const rows =
    list === "recent"
      ? await base.innerJoin(songSings, and(eq(songSings.songId, songs.id), eq(songSings.userId, userId))).where(and(eq(songs.enabled, true), like)).orderBy(desc(songSings.lastAt)).limit(50)
      : list === "favorites"
        ? await base.innerJoin(songFavorites, and(eq(songFavorites.songId, songs.id), eq(songFavorites.userId, userId))).where(and(eq(songs.enabled, true), like)).orderBy(desc(songFavorites.createdAt)).limit(100)
        : await base.where(and(eq(songs.enabled, true), like)).orderBy(desc(songs.plays), asc(songs.title)).limit(50).offset(f.offset ?? 0);
  return { songs: rows.map((r) => ({ ...card(r.s), favorite: r.fav })) };
}

// The Songs tab's front page: every genre that has songs, in GENRES order, with its count and most-sung few. A song
// shows in each of its genres.
// shortcut: reads every live song's tags in one query (fine for a few thousand songs); window it in SQL if the library gets huge.
export async function browse() {
  const rows = await db.select().from(songs).where(eq(songs.enabled, true)).orderBy(desc(songs.plays), asc(songs.title));
  const by = new Map<string, (typeof songs.$inferSelect)[]>();
  for (const s of rows) {
    const gs = s.genres.filter((g) => (GENRES as readonly string[]).includes(g));
    for (const g of gs.length ? gs : ["Other"]) by.set(g, [...(by.get(g) ?? []), s]);
  }
  return { genres: GENRES.filter((g) => by.has(g)).map((g) => ({ genre: g, count: by.get(g)!.length, songs: by.get(g)!.slice(0, 10).map(card) })) };
}

// Star a song (Favorites) or take the star off.
export async function setFavorite(userId: string, songId: string, on: boolean) {
  if (on) {
    await getSong(songId);
    await db.insert(songFavorites).values({ userId, songId }).onConflictDoNothing();
  } else await db.delete(songFavorites).where(and(eq(songFavorites.userId, userId), eq(songFavorites.songId, songId)));
  return { songId, favorite: on };
}

// A song was sung (it started): it goes to the top of the singer's Recents (and a duet partner's).
export const recordSing = (userIds: string[], songId: string) =>
  userIds.length
    ? db
        .insert(songSings)
        .values(userIds.map((userId) => ({ userId, songId })))
        .onConflictDoUpdate({ target: [songSings.userId, songSings.songId], set: { lastAt: sql`now()`, times: sql`${songSings.times} + 1` } })
    : Promise.resolve();

export async function getSong(songId: string) {
  const [s] = await db.select().from(songs).where(eq(songs.id, songId));
  if (!s || !s.enabled) throw new AppError("SONG_NOT_FOUND", 404, "That song isn't available");
  return s;
}

// What a phone needs to sing or follow along: the files and the lyrics.
export async function songDetail(songId: string) {
  const s = await getSong(songId);
  return { ...card(s), track: file(s.track)!, original: file(s.original), lyrics: s.lyrics };
}

// ---------- admin ----------

export type SongFields = { title?: string; artist?: string; durationMs?: number | null; enabled?: boolean; pending?: boolean; lyrics?: string; genres?: string[]; voice?: string | null };
export type SongFiles = { track?: File; original?: File; cover?: File };

function checkLyrics(lyrics: string) {
  if (lrcTimes(lyrics).length < 2) throw new AppError("BAD_LYRICS", 400, "Lyrics must be an LRC file with timed lines like [00:12.50]");
}

const uploader = alias(users, "uploader");
// The panel's list leaves the lyrics out (200+ songs of LRC made the page slow); one song (songId) carries them, for its edit page.
export async function listAll(songId?: string) {
  const rows = await db
    .select({ s: songs, by: { displayName: uploader.displayName, publicId: uploader.publicId } })
    .from(songs)
    .leftJoin(uploader, eq(uploader.id, songs.uploadedBy))
    .where(songId ? eq(songs.id, songId) : undefined)
    .orderBy(desc(songs.createdAt));
  return {
    songs: rows.map(({ s, by }) => ({ ...card(s), enabled: s.enabled, pending: s.pending, plays: s.plays, givenDurationMs: s.durationMs, track: file(s.track), original: file(s.original), ...(songId && { lyrics: s.lyrics }), createdAt: s.createdAt, uploadedBy: by?.publicId ? by : null })),
  };
}

// ---------- the website's Add songs page ----------

// Why this person may add songs, or null: they manage songs (staff), were made a song uploader, or Free song upload is on.
export async function uploadAccess(user: User): Promise<"staff" | "uploader" | "everyone" | null> {
  if (await can(user, "songs.manage")) return "staff";
  if (user.songUploader) return "uploader";
  return (await freeSongsOn()) ? "everyone" : null;
}
export async function assertCanUpload(user: User) {
  if (!(await uploadAccess(user))) throw new AppError("SONG_UPLOAD_NOT_ALLOWED", 403, "You can't add songs. Ask the VoyaLive team for song uploading access.");
}

// The songs this person added, newest first.
export async function mySongs(userId: string) {
  const rows = await db.select().from(songs).where(eq(songs.uploadedBy, userId)).orderBy(desc(songs.createdAt)).limit(200);
  return { songs: rows.map((s) => ({ ...card(s), enabled: s.enabled, pending: s.pending, plays: s.plays, createdAt: s.createdAt })) };
}

export async function createSong(actor: User, f: SongFields & { title: string; lyrics: string }, files: SongFiles) {
  if (!files.track) throw new AppError("VALIDATION_ERROR", 400, "A song needs its backing track");
  if (!files.cover) throw new AppError("VALIDATION_ERROR", 400, "A song needs a cover picture");
  checkLyrics(f.lyrics);
  const [s] = await db
    .insert(songs)
    .values({
      title: f.title,
      artist: f.artist ?? "",
      lyrics: f.lyrics,
      durationMs: f.durationMs ?? null,
      genres: f.genres ?? [],
      voice: f.voice ?? null,
      enabled: !f.pending && (f.enabled ?? true),
      pending: !!f.pending,
      track: await storeAudio(files.track),
      original: files.original ? await storeAudio(files.original) : null,
      cover: (await store(files.cover, ["image"])).name,
      uploadedBy: actor.id,
    })
    .returning();
  return card(s!);
}

export async function updateSong(_actor: User, songId: string, f: SongFields, files: SongFiles) {
  if (f.lyrics !== undefined) checkLyrics(f.lyrics);
  // Showing or hiding a waiting song is the decision on it: approved, or turned down (stays hidden).
  const patch: Partial<typeof songs.$inferInsert> = { ...f, ...(f.enabled !== undefined && { pending: false }) };
  if (files.track) patch.track = await storeAudio(files.track);
  if (files.original) patch.original = await storeAudio(files.original);
  if (files.cover) patch.cover = (await store(files.cover, ["image"])).name;
  const [s] = await db.update(songs).set(patch).where(eq(songs.id, songId)).returning();
  if (!s) throw new AppError("SONG_NOT_FOUND", 404);
  return card(s);
}
