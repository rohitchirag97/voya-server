import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import { vTags } from "../db/schema";
import { AppError } from "../lib/errors";

// V tag types, made in the admin panel (V tags): a name and a colour. Staff give one to a person (Users > V tag).
export type VTagInput = { label: string; color: string; description: string };
const HEX = /^#[0-9a-f]{6}$/i;

export const listVTags = () =>
  db.select({ key: vTags.id, label: vTags.label, color: vTags.color, description: vTags.description, sortOrder: vTags.sortOrder }).from(vTags).orderBy(asc(vTags.sortOrder), asc(vTags.createdAt));

function check(t: VTagInput) {
  if (!HEX.test(t.color)) throw new AppError("BAD_COLOR", 400, "Pick a colour like #2F9BFF");
}

export async function createVTag(t: VTagInput) {
  check(t);
  const [row] = await db.insert(vTags).values({ id: `V${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`, ...t }).returning();
  return row!;
}

export async function updateVTag(id: string, t: VTagInput) {
  check(t);
  const [row] = await db.update(vTags).set(t).where(eq(vTags.id, id)).returning();
  if (!row) throw new AppError("NOT_FOUND", 404, "No such V tag");
  return row;
}

// Everyone who had it loses it (the column's foreign key sets it to null).
export async function deleteVTag(id: string) {
  const [row] = await db.delete(vTags).where(eq(vTags.id, id)).returning({ id: vTags.id });
  if (!row) throw new AppError("NOT_FOUND", 404, "No such V tag");
  return { deleted: true };
}

export async function assertVTag(id: string) {
  const [row] = await db.select({ id: vTags.id }).from(vTags).where(eq(vTags.id, id));
  if (!row) throw new AppError("NOT_FOUND", 404, "No such V tag");
}
