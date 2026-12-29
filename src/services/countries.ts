import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db, isUniqueViolation, type Tx } from "../db";
import { countries, rooms, users } from "../db/schema";
import { AppError } from "../lib/errors";

// Countries, added in the admin panel (Countries) with no app update: each has its own rooms, live streams, pinned rooms
// and first two digits of its users' 9-digit IDs. An account without a country yet counts as India.
export const HOME_COUNTRY = "IN";
const IDS_PER_COUNTRY = 10_000_000; // 2-digit prefix + 7 digits

export const listCountries = () =>
  db.select({ code: countries.code, name: countries.name }).from(countries).where(eq(countries.enabled, true)).orderBy(asc(countries.name));

export const allCountries = () =>
  db
    .select({
      code: countries.code, name: countries.name, idPrefix: countries.idPrefix, enabled: countries.enabled,
      users: sql<number>`(select count(*) from ${users} u where u.country = "countries"."code" and u.display_name is not null)`.mapWith(Number),
      rooms: sql<number>`(select count(*) from ${rooms} r where r.country = "countries"."code" and r.kind = 'AUDIO' and r.status = 'LIVE')`.mapWith(Number),
    })
    .from(countries)
    .orderBy(asc(countries.name));

export async function createCountry(c: { code: string; name: string; idPrefix: number }) {
  try {
    const [row] = await db.insert(countries).values({ ...c, lastId: c.idPrefix * IDS_PER_COUNTRY }).returning();
    return row!;
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("COUNTRY_TAKEN", 409, "That country code or ID prefix is already used");
    throw e;
  }
}

export async function updateCountry(code: string, patch: { name?: string; enabled?: boolean }) {
  if (code === HOME_COUNTRY && patch.enabled === false) throw new AppError("HOME_COUNTRY", 400, "India can't be turned off");
  const [row] = await db.update(countries).set(patch).where(eq(countries.code, code)).returning();
  if (!row) throw new AppError("NOT_FOUND", 404, "No such country");
  return row;
}

// The next 9-digit ID for a country. India keeps its original sequence (630000001, ...).
export async function nextPublicId(tx: Tx, code: string | null) {
  if (!code || code === HOME_COUNTRY) return sql<number>`nextval('user_public_id_seq')`;
  const [c] = await tx.update(countries).set({ lastId: sql`${countries.lastId} + 1` }).where(eq(countries.code, code)).returning({ id: countries.lastId, prefix: countries.idPrefix });
  if (!c?.id) throw new AppError("BAD_COUNTRY", 400, "Pick a country from the list");
  if (c.id >= (c.prefix + 1) * IDS_PER_COUNTRY) throw new AppError("IDS_USED_UP", 409, "This country has run out of IDs");
  return c.id;
}

// A person's country moves their rooms with it (a pinned one is unpinned; the official room stays put).
export async function setCountry(tx: Tx, userId: string, code: string) {
  const [c] = await tx.select({ code: countries.code }).from(countries).where(and(eq(countries.code, code), eq(countries.enabled, true)));
  if (!c) throw new AppError("BAD_COUNTRY", 400, "Pick a country from the list");
  await tx.update(users).set({ country: code, updatedAt: new Date() }).where(eq(users.id, userId));
  await tx.update(rooms).set({ country: code, pinSlot: null }).where(and(eq(rooms.hostUserId, userId), ne(rooms.country, code), eq(rooms.official, false)));
}
