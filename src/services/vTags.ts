import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { users, vTags } from "../db/schema";
import { AppError } from "../lib/errors";

// V tag types, made in the admin panel (V tags): a name and a colour. Staff give one to a person (Users > V tag).
export type VTagInput = { label: string; color: string; description: string; sortOrder?: number };
const HEX = /^#[0-9a-f]{6}$/i;

export const listVTags = () =>
  db.select({ key: vTags.id, label: vTags.label, color: vTags.color, description: vTags.description, sortOrder: vTags.sortOrder }).from(vTags).orderBy(asc(vTags.sortOrder), asc(vTags.createdAt));

function check(t: VTagInput) {
  if (!HEX.test(t.color)) throw new AppError("BAD_COLOR", 400, "Pick a colour like #2F9BFF");
}

// A new type goes to the bottom of the order.
export async function createVTag(t: VTagInput) {
  check(t);
  const last = (await db.select({ n: sql<number>`coalesce(max(${vTags.sortOrder}), 0)::int` }).from(vTags))[0]!.n;
  const [row] = await db.insert(vTags).values({ id: `V${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`, ...t, sortOrder: t.sortOrder ?? last + 10 }).returning();
  return row!;
}

export async function updateVTag(id: string, t: VTagInput) {
  check(t);
  const [row] = await db.update(vTags).set(t).where(eq(vTags.id, id)).returning();
  if (!row) throw new AppError("NOT_FOUND", 404, "No such V tag");
  if (t.sortOrder !== undefined) await reorderHolders();
  return row;
}

// The whole order at once (dragged in the panel): every type, top first.
export async function setVTagOrder(ids: string[]) {
  const all = await listVTags();
  if (ids.length !== all.length || new Set(ids).size !== ids.length || !all.every((t) => ids.includes(t.key)))
    throw new AppError("ORDER_OUT_OF_DATE", 409, "The list changed. Reload the page and try again.");
  await db.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) await tx.update(vTags).set({ sortOrder: (i + 1) * 10 }).where(eq(vTags.id, id));
  });
  await reorderHolders();
  return { order: ids };
}

// The order changed: put everyone's tags back in order (the first is the one on pictures and names).
const reorderHolders = () =>
  db.execute(sql`update ${users} set v_tags = (select coalesce(array_agg(t.id order by t.sort_order, t.created_at), '{}') from ${vTags} t where t.id = any(${users.vTags}))
    where cardinality(${users.vTags}) > 1`);

// Everyone who had it loses it.
export async function deleteVTag(id: string) {
  const [row] = await db.delete(vTags).where(eq(vTags.id, id)).returning({ id: vTags.id });
  if (!row) throw new AppError("NOT_FOUND", 404, "No such V tag");
  await db.update(users).set({ vTags: sql`array_remove(${users.vTags}, ${id})` }).where(sql`${id} = any(${users.vTags})`);
  return { deleted: true };
}

// Picked types, checked and put in the types' order (the first is the one shown on pictures and names).
export async function orderVTags(ids: string[]) {
  const all = await listVTags();
  const want = new Set(ids);
  for (const id of want) if (!all.some((t) => t.key === id)) throw new AppError("NOT_FOUND", 404, "No such V tag");
  return all.filter((t) => want.has(t.key)).map((t) => t.key);
}
