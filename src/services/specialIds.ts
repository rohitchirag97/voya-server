import { and, eq, ne } from "drizzle-orm";
import { db, isUniqueViolation } from "../db";
import { users, type SpecialIdStyle } from "../db/schema";
import { AppError } from "../lib/errors";
import { nextPublicId } from "./countries";

// Special IDs are 4-6 letters/digits (older 3-9 ones stay valid), stored in capitals so "vip88" and "VIP88" are the same ID.
export const normalizeSpecialId = (s: string) => s.trim().toUpperCase();

// Give a user a special ID, or remove it with null. Each special ID belongs to one user.
// `style`: the badge colour (kept as it was when not given).
export async function setSpecialId(userId: string, raw: string | null, style?: SpecialIdStyle) {
  const specialId = raw === null ? null : normalizeSpecialId(raw);
  if (specialId !== null && !/^[A-Z0-9]{4,6}$/.test(specialId)) throw new AppError("BAD_SPECIAL_ID", 400, "Special ID must be 4-6 letters or numbers");
  try {
    const [u] = await db.update(users).set({ specialId, ...(style && { specialIdStyle: style }), updatedAt: new Date() }).where(eq(users.id, userId)).returning();
    if (!u) throw new AppError("USER_NOT_FOUND", 404);
    return u;
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("SPECIAL_ID_TAKEN", 409, "That special ID belongs to someone else");
    throw e;
  }
}

// Official ID: a staff account's profile ID swapped for a 3-4 digit number (100-9999) like 111 or 2026, easy to type and
// find (search and lookups take 3, 4 or 9 digits). Never clashes with 9-digit IDs, 6-9 digit room numbers or 4-6 character
// special IDs; old 3-character special IDs are checked. null gives them a regular 9-digit ID again.
export async function setOfficialId(userId: string, officialId: number | null) {
  if (officialId !== null && !(Number.isInteger(officialId) && officialId >= 100 && officialId <= 9999))
    throw new AppError("BAD_OFFICIAL_ID", 400, "Official ID must be a number from 100 to 9999");
  const [u] = await db.select({ staffRole: users.staffRole, country: users.country }).from(users).where(eq(users.id, userId));
  if (!u) throw new AppError("USER_NOT_FOUND", 404);
  if (officialId !== null && !u.staffRole) throw new AppError("NOT_STAFF", 400, "Only staff accounts can have an official ID");
  if (officialId !== null) {
    const [clash] = await db.select({ id: users.id }).from(users).where(and(eq(users.specialId, String(officialId)), ne(users.id, userId)));
    if (clash) throw new AppError("OFFICIAL_ID_TAKEN", 409, `Someone has the special ID ${officialId}`);
  }
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ publicId: officialId ?? (await nextPublicId(tx, u.country)), updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      return row!;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("OFFICIAL_ID_TAKEN", 409, `ID ${officialId} belongs to someone else`);
    throw e;
  }
}
