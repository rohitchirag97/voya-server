import { Hono } from "hono";
import { emitToRoom } from "../io";
import { getSnapshot } from "../services/rooms";
import { z } from "zod";
import { eq, or } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";
import { json, requireAuth, type Env } from "../http";
import { AppError } from "../lib/errors";
import { can, requirePerm } from "../services/roles";
import { createItem, deleteBackground, giftOptions, giveToUser, listItems, recentGrants, revokeGrant, updateItem, type ItemKind } from "../services/items";
import { normalizeSpecialId } from "../services/specialIds";
import { rewardItem } from "./events";

// Admin panel > Items (owner/admin): badges, frames, profile card decorations, chat bubbles and entry effects with
// uploaded artwork, each an event prize and/or a Mall item. Give to user (owner only): coins and items, with a reason.
export const itemRoutes = new Hono<Env>();
itemRoutes.use("/admin/items", requireAuth, requirePerm("items.manage"));
itemRoutes.use("/admin/items/*", requireAuth, requirePerm("items.manage"));

const KINDS = ["BADGE", "MEDAL", "AVATAR_FRAME", "CARD_DECOR", "CHAT_BUBBLE", "ENTRY_EFFECT", "SEAT_SKIN", "ROOM_BACKGROUND"] as const;
const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Colour as #RRGGBB");
const fields = z.object({
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().max(120).optional(),
  enabled: z.enum(["true", "false"]).optional(),
  forPrize: z.enum(["true", "false"]).optional(),
  forMall: z.enum(["true", "false"]).optional(),
  internal: z.enum(["true", "false"]).optional(),
  from: colour.optional(),
  to: colour.optional(),
  border: colour.optional(),
  text: colour.optional(),
  edge: z.coerce.number().min(0).max(100).optional(), // profile cards: where the card's top edge crosses the art, % from its top
  mallPrice: z.coerce.number().int().min(1).max(100_000_000).optional(), // coins; "" = not for sale
  mallDays: z.coerce.number().int().min(1).max(3650).optional(), // "" = forever
  // Room backgrounds: who may use it, and the level or SVIP tier when that's the rule.
  access: z.enum(["everyone", "level", "svip", "owned"]).optional(),
  accessAt: z.coerce.number().int().min(1).max(1000).optional(),
  isDefault: z.enum(["true", "false"]).optional(), // room backgrounds
});

// Multipart: name, description (badges), flags, bubble colours (from, to, border, text), and up to two files ("art", or
// the older "image" / "svga"): an SVGA, a PNG/WebP/JPEG picture, or one of each.
export async function itemForm(c: { req: { formData: () => Promise<FormData> } }) {
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AppError("VALIDATION_ERROR", 400, "Send the item as a form");
  const str = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : undefined);
  const parsed = fields.safeParse({ name: str("name"), description: str("description"), enabled: str("enabled"), forPrize: str("forPrize"), forMall: str("forMall"), internal: str("internal"), from: str("from"), to: str("to"), border: str("border"), text: str("text"), edge: str("edge") || undefined, mallPrice: str("mallPrice") || undefined, mallDays: str("mallDays") || undefined, access: str("access") || undefined, accessAt: str("accessAt") || undefined, isDefault: str("isDefault") });
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", 400, parsed.error.issues[0]?.message ?? "Check the item's details");
  if ((parsed.data.access === "level" || parsed.data.access === "svip") && !parsed.data.accessAt) throw new AppError("VALIDATION_ERROR", 400, "Enter the level or SVIP tier it needs");
  const f = parsed.data;
  const files = ["art", "image", "svga"].flatMap((k) => form.getAll(k)).filter((f): f is File => f instanceof File && f.size > 0);
  return {
    name: f.name,
    description: f.description,
    enabled: f.enabled === undefined ? undefined : f.enabled === "true",
    forPrize: f.forPrize === undefined ? undefined : f.forPrize === "true",
    forMall: f.forMall === undefined ? undefined : f.forMall === "true",
    internal: f.internal === undefined ? undefined : f.internal === "true",
    bubble: f.from && f.to && f.border && f.text ? { from: f.from, to: f.to, border: f.border, text: f.text } : undefined,
    edge: f.edge,
    access: f.access ? { who: f.access, at: f.accessAt ?? 0 } : undefined,
    isDefault: f.isDefault === undefined ? undefined : f.isDefault === "true",
    // Mall price: only sent by the Items form (both fields; an empty one clears it).
    mall: form.has("mallPrice") ? { price: f.mallPrice ?? null, days: f.mallDays ?? null } : undefined,
    // Sorted into picture and animation by what they really are (services/items.ts artwork).
    lockedArt: (() => { const f = form.get("lockedArt"); return f instanceof File && f.size > 0 ? f : null; })(), // seat skins: the locked seat
    image: files[0] ?? null,
    svga: files[1] ?? null,
  };
}

itemRoutes.get("/admin/items", async (c) => c.json({ items: await listItems() }));

itemRoutes.post("/admin/items/:kind{BADGE|MEDAL|AVATAR_FRAME|CARD_DECOR|CHAT_BUBBLE|ENTRY_EFFECT|SEAT_SKIN|ROOM_BACKGROUND}", async (c) => {
  const id = await createItem({ kind: c.req.param("kind") as ItemKind, ...(await itemForm(c)) });
  return c.json({ id }, 201);
});

// Delete a room background (other kinds can only be hidden). Rooms using it switch to the default now.
itemRoutes.delete("/admin/items/ROOM_BACKGROUND/:id", async (c) => {
  for (const roomId of await deleteBackground(c.req.param("id").slice(0, 64))) emitToRoom(roomId, "room:state", await getSnapshot(roomId));
  return c.json({ ok: true });
});

itemRoutes.patch("/admin/items/:kind{BADGE|MEDAL|AVATAR_FRAME|CARD_DECOR|CHAT_BUBBLE|ENTRY_EFFECT|SEAT_SKIN|ROOM_BACKGROUND}/:id", async (c) => {
  const kind = c.req.param("kind") as (typeof KINDS)[number];
  await updateItem(kind, c.req.param("id").slice(0, 64), await itemForm(c));
  return c.json({ ok: true });
});

// ---------- give to user (owner only) ----------

itemRoutes.use("/admin/grants", requireAuth, requirePerm("grants.give"));
itemRoutes.use("/admin/grants/*", requireAuth, requirePerm("grants.give"));
// Recent grants, and every item that can be given (so this works without the Items switch).
itemRoutes.get("/admin/grants", async (c) => c.json({ grants: await recentGrants(), items: [...(await listItems()), ...(await giftOptions())] }));
itemRoutes.post("/admin/grants", async (c) => {
  const b = await json(c, z.object({ user: z.string().trim().min(3).max(20), reason: z.string().trim().min(3, "Write a reason").max(300), items: z.array(rewardItem).min(1, "Add something to give").max(10) }));
  // The person by their 9-digit ID or their Special ID.
  const id = /^\d{1,10}$/.test(b.user) ? Number(b.user) : null;
  const [u] = await db
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .where(id !== null ? or(eq(users.publicId, id), eq(users.specialId, b.user)) : eq(users.specialId, normalizeSpecialId(b.user)));
  if (!u) throw new AppError("USER_NOT_FOUND", 404, "No user with that ID");
  // A Special ID voucher lets them claim any free ID, so it needs the Special ID switch as well.
  if (b.items.some((i) => i.type === "SPECIAL_ID") && !(await can(c.get("user"), "users.specialId")))
    throw new AppError("FORBIDDEN", 403, "Giving a Special ID needs the Set Special IDs access");
  return c.json({ ...(await giveToUser(c.get("user"), u.id, b.items, b.reason)), user: u });
});

// Take a grant back (coins that are left, badges, items, SVIP time, the Special ID voucher).
itemRoutes.post("/admin/grants/:id/revoke", async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param("id"));
  return c.json(await revokeGrant(c.get("user"), id));
});
