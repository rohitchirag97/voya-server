import { and, count, desc, eq, gt, min } from "drizzle-orm";
import { db } from "../db";
import { bannedWords, users, wordHits, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { compile, fold, type Filter } from "../lib/wordFilter";

// Banned words on everything people type that others see (lib/wordFilter.ts does the matching). A hit refuses the text
// with a message saying why, and is logged for the admin panel. Messages (room chat, DMs, family chat): 3 hits in 10
// minutes and that person can't send any message for 10 minutes. Staff are checked too.

export type Place = "ROOM_CHAT" | "DM" | "FAMILY_CHAT" | "NAME" | "BIO" | "ROOM" | "CAPTION" | "FAMILY_NAME";
const MESSAGES: Place[] = ["ROOM_CHAT", "DM", "FAMILY_CHAT"];
export const STRIKES = 3;
export const MUTE_MS = 10 * 60_000;
const RELOAD_MS = 60_000; // other changes (a second server, a direct SQL edit) show up within a minute

let filter: Filter | null = null;
let loadedAt = 0;
async function current() {
  if (!filter || Date.now() - loadedAt > RELOAD_MS) {
    filter = compile(await db.select({ word: bannedWords.word, whole: bannedWords.whole }).from(bannedWords));
    loadedAt = Date.now();
  }
  return filter;
}
export const reload = () => void (filter = null);

// Throws if this message may not go out: they're muted for earlier hits, or it has a banned word.
export async function assertClean(user: Pick<User, "id">, place: Place, ...texts: (string | null | undefined)[]) {
  const message = MESSAGES.includes(place);
  if (message) {
    const left = await muteLeft(user.id);
    if (left > 0) throw new AppError("WORDS_MUTED", 429, `You can't send messages for ${Math.ceil(left / 60_000)} more min because of banned words`);
  }
  const check = await current();
  for (const text of texts) {
    const word = text ? check(text) : null;
    if (!word) continue;
    await db.insert(wordHits).values({ userId: user.id, place, text: text!.slice(0, 1000), word });
    const left = message ? await muteLeft(user.id) : 0;
    throw new AppError(
      "BANNED_WORDS",
      400,
      left > 0 ? `That has words that aren't allowed. You can't send messages for ${Math.ceil(left / 60_000)} min.` : "That has words that aren't allowed here. Please change it.",
    );
  }
}

// How long they still can't send messages: STRIKES hits within MUTE_MS mute them until MUTE_MS after the first of them.
async function muteLeft(userId: string) {
  const since = new Date(Date.now() - MUTE_MS);
  const recent = await db.select({ at: wordHits.createdAt }).from(wordHits).where(and(eq(wordHits.userId, userId), gt(wordHits.createdAt, since))).orderBy(desc(wordHits.createdAt)).limit(STRIKES);
  if (recent.length < STRIKES) return 0;
  return recent[STRIKES - 1]!.at.getTime() + MUTE_MS - Date.now();
}

// ---------- admin ----------

export async function list() {
  const [words, hits, top] = await Promise.all([
    db.select().from(bannedWords).orderBy(bannedWords.word),
    db
      .select({ id: wordHits.id, userId: wordHits.userId, displayName: users.displayName, publicId: users.publicId, place: wordHits.place, text: wordHits.text, word: wordHits.word, createdAt: wordHits.createdAt })
      .from(wordHits)
      .innerJoin(users, eq(users.id, wordHits.userId))
      .orderBy(desc(wordHits.id))
      .limit(100),
    db.select({ word: wordHits.word, n: count(), first: min(wordHits.createdAt) }).from(wordHits).groupBy(wordHits.word).orderBy(desc(count())).limit(20),
  ]);
  return { words, hits, top };
}

export async function add(word: string, whole: boolean) {
  const w = word.trim().toLowerCase();
  if (!fold(w)) throw new AppError("BAD_WORD", 400, "Type a word with letters in it");
  const [row] = await db.insert(bannedWords).values({ word: w, whole }).onConflictDoUpdate({ target: bannedWords.word, set: { whole } }).returning();
  reload();
  return row!;
}

export async function remove(id: string) {
  await db.delete(bannedWords).where(eq(bannedWords.id, id));
  reload();
}
