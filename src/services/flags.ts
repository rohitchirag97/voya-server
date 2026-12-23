import { eq } from "drizzle-orm";
import { db } from "../db";
import { featureFlags } from "../db/schema";
import { io } from "../io";
import { AppError } from "../lib/errors";
import { levelOf } from "../lib/levels";
import type { User } from "../db/schema";

// Feature switches (admin panel > Feature switches). Off until someone turns them on: a key with no row is off.
// "games": one switch for every coin game (Greedy Jungle and Galaxy, Rocket, Lucky Slots, Roulette).
export const GAMES = "games";

// shortcut: cached per process (cleared on every change made here), so with several server instances a switch takes
// up to CACHE_MS to reach the others; move to a shared cache or pub/sub before scaling out.
const CACHE_MS = 30_000;
let cache: { at: number; games: boolean } | null = null;

export async function gamesOn() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.games;
  const [row] = await db.select({ enabled: featureFlags.enabled }).from(featureFlags).where(eq(featureFlags.key, GAMES));
  cache = { at: Date.now(), games: !!row?.enabled };
  return cache.games;
}

export async function assertGamesOn() {
  if (!(await gamesOn())) throw new AppError("GAMES_OFF", 403, "Games aren't available right now");
}

// The coin games (anything you bet coins on) open at this level; the app shows them locked below it.
export const MIN_GAME_LEVEL = 3;
export async function assertCanPlay(user: Pick<User, "xp">) {
  await assertGamesOn();
  if (levelOf(user.xp) < MIN_GAME_LEVEL) throw new AppError("GAME_LEVEL", 403, `Upgrade to Level ${MIN_GAME_LEVEL} to unlock games`);
}

export async function setGamesOn(enabled: boolean, by: string) {
  await db
    .insert(featureFlags)
    .values({ key: GAMES, enabled, updatedBy: by })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled, updatedBy: by, updatedAt: new Date() } });
  cache = null;
  io.emit("app:games", { enabled }); // open apps show or hide the games right away
  return { games: enabled };
}

// "songs.freeUpload": every user may add karaoke songs on the website's Add songs page, not only song uploaders.
// Read only on upload and on that page, so no cache.
export const FREE_SONGS = "songs.freeUpload";
export async function freeSongsOn() {
  const [row] = await db.select({ enabled: featureFlags.enabled }).from(featureFlags).where(eq(featureFlags.key, FREE_SONGS));
  return !!row?.enabled;
}
// "songs.autoApprove": songs users add go into the app at once. Off (the default): they wait for staff approval.
export const SONGS_AUTO_APPROVE = "songs.autoApprove";
export async function songsAutoApproveOn() {
  const [row] = await db.select({ enabled: featureFlags.enabled }).from(featureFlags).where(eq(featureFlags.key, SONGS_AUTO_APPROVE));
  return !!row?.enabled;
}
export async function setSongsAutoApproveOn(enabled: boolean, by: string) {
  await db
    .insert(featureFlags)
    .values({ key: SONGS_AUTO_APPROVE, enabled, updatedBy: by })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled, updatedBy: by, updatedAt: new Date() } });
  return { songAutoApprove: enabled };
}
export async function setFreeSongsOn(enabled: boolean, by: string) {
  await db
    .insert(featureFlags)
    .values({ key: FREE_SONGS, enabled, updatedBy: by })
    .onConflictDoUpdate({ target: featureFlags.key, set: { enabled, updatedBy: by, updatedAt: new Date() } });
  return { freeSongUpload: enabled };
}
