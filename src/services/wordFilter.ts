import { count, desc, eq, gt, max, min } from "drizzle-orm";
import { db } from "../db";
import { bannedWords, users, wordHits, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { compile, fold, type Filter } from "../lib/wordFilter";

// Banned words on everything people type that others see (lib/wordFilter.ts does the matching). A hit refuses the text
// with a message saying why (they can fix it and send again), and is logged for the admin panel, which lists repeat
// offenders for staff to deal with. No automatic mute: it annoyed people more than it stopped anyone. Staff are checked too.

export type Place = "ROOM_CHAT" | "DM" | "FAMILY_CHAT" | "NAME" | "BIO" | "ROOM" | "CAPTION" | "FAMILY_NAME";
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

// Throws if any of the texts has a banned word.
export async function assertClean(user: Pick<User, "id">, place: Place, ...texts: (string | null | undefined)[]) {
  const check = await current();
  for (const text of texts) {
    const word = text ? check(text) : null;
    if (!word) continue;
    await db.insert(wordHits).values({ userId: user.id, place, text: text!.slice(0, 1000), word });
    throw new AppError("BANNED_WORDS", 400, "That has words that aren't allowed here. Please change it.");
  }
}

// ---------- admin ----------

export async function list() {
  const day = new Date(Date.now() - 24 * 3600_000);
  const [words, hits, top, offenders] = await Promise.all([
    db.select().from(bannedWords).orderBy(bannedWords.word),
    db
      .select({ id: wordHits.id, userId: wordHits.userId, displayName: users.displayName, publicId: users.publicId, place: wordHits.place, text: wordHits.text, word: wordHits.word, createdAt: wordHits.createdAt })
      .from(wordHits)
      .innerJoin(users, eq(users.id, wordHits.userId))
      .orderBy(desc(wordHits.id))
      .limit(100),
    db.select({ word: wordHits.word, n: count(), first: min(wordHits.createdAt) }).from(wordHits).groupBy(wordHits.word).orderBy(desc(count())).limit(20),
    // Repeat offenders: most caught in the last 24 hours, for staff to warn or ban.
    db
      .select({ userId: wordHits.userId, displayName: users.displayName, publicId: users.publicId, n: count(), last: max(wordHits.createdAt) })
      .from(wordHits)
      .innerJoin(users, eq(users.id, wordHits.userId))
      .where(gt(wordHits.createdAt, day))
      .groupBy(wordHits.userId, users.displayName, users.publicId)
      .orderBy(desc(count()))
      .limit(20),
  ]);
  return { words, hits, top, offenders };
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
