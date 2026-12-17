import { randomUUID } from "node:crypto";
import { inflateSync } from "node:zlib";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { and, asc, desc, eq, gt, gte, type AnyColumn, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { config } from "../config";
import { db, isUniqueViolation } from "../db";
import { adminDeductions, adminGrants, badges, cosmetics, giftBag, giftCatalog, notices, rooms, specialIdVouchers, svipGrants, userBadges, userCosmetics, users, walletAccounts, walletLedger, type RewardItem, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { grantBadge, revokeBadge } from "./badges";
import { checkEffect } from "./giftAdmin";
import { normalizeSpecialId } from "./specialIds";

// Items made in the admin panel (Items): badges, avatar frames, profile card decorations, chat bubbles and entry
// effects, with uploaded artwork (PNG/WebP, or animated SVGA), each marked as an event prize and/or a Mall item. They're
// exclusive: only people who own one (user_cosmetics; won, given, or later bought) can wear it. Also: granting every
// kind of item, direct grants by the owner, Special ID vouchers, and expiry.

export const ITEM_FILES_DIR = () => join(config.uploadsDir, "items");
export type ItemKind = "BADGE" | "MEDAL" | "AVATAR_FRAME" | "CARD_DECOR" | "CHAT_BUBBLE" | "ENTRY_EFFECT" | "SEAT_SKIN" | "ROOM_BACKGROUND";
const now = () => new Date();
const until = (days: number | null) => (days === null ? null : new Date(Date.now() + days * 86_400_000));

// What a file really is, from its first bytes (its name and the box it was chosen in can be wrong).
export async function fileType(file: File) {
  const h = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const text = String.fromCharCode(...h);
  if (h[0] === 0x89 && h[1] === 0x50) return "png";
  if (h[0] === 0xff && h[1] === 0xd8) return "jpg";
  if (text.slice(8, 12) === "WEBP") return "webp";
  if ((h[0] === 0x50 && h[1] === 0x4b) || h[0] === 0x78) return "svga"; // SVGA 1 (zip) or SVGA 2 (zlib)
  if (text.startsWith("GIF")) return "gif";
  if (text.trimStart().startsWith("<")) return "svg";
  return null;
}
const NOT_OK: Record<string, string> = {
  gif: "That file is a GIF. Use a PNG, WebP or JPEG picture, or an SVGA for animation.",
  svg: "That file is an SVG drawing. Export it as a PNG (or an SVGA for animation).",
};

// Pictures (PNG, WebP, JPEG) up to 2 MB, SVGA animations up to 25 MB; fresh names, served at /games/items/<name>.
// `want` is what the caller needs; a picture where an animation is needed (or the other way round) is refused.
export async function saveItemFile(file: File, want: "image" | "svga") {
  const ext = await fileType(file);
  if (!ext || NOT_OK[ext]) throw new AppError("BAD_MEDIA", 400, (ext && NOT_OK[ext]) || "That file isn't a picture (PNG, WebP, JPEG) or an SVGA animation");
  if (want === "image" && ext === "svga") throw new AppError("BAD_MEDIA", 400, "That's an SVGA animation. Choose it under Animation, not Picture.");
  if (want === "svga" && ext !== "svga") throw new AppError("BAD_MEDIA", 400, "That's a picture, not an SVGA animation");
  if (want === "svga") await checkEffect(file); // SVGA 2.x only (the app can't play 1.x)
  if (file.size > (want === "image" ? 2 : 25) * 1024 * 1024) throw new AppError("MEDIA_TOO_LARGE", 413, want === "image" ? "Picture is too large (max 2 MB)" : "Animation is too large (max 25 MB)");
  const name = `${randomUUID()}.${ext}`;
  await mkdir(ITEM_FILES_DIR(), { recursive: true });
  await Bun.write(join(ITEM_FILES_DIR(), name), file);
  return `games/items/${name}`;
}

// A picture's or animation's own width and height, read from the file (PNG, JPEG, WebP, SVGA 2.x); null if unknown.
// Badges keep their shape (they're often wide), so the app needs it.
export async function artSize(file: Blob): Promise<{ w: number; h: number } | null> {
  const b = new Uint8Array(await file.arrayBuffer());
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u32 = (i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
  const le16 = (i: number) => b[i]! | (b[i + 1]! << 8);
  const le24 = (i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
  if (b[0] === 0x89 && b[1] === 0x50) return { w: u32(16), h: u32(20) }; // PNG IHDR
  if (b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the markers to the frame header (SOF0-15, not DHT/JPG/DAC).
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: u16(i + 7), h: u16(i + 5) };
      i += 2 + u16(i + 2);
    }
    return null;
  }
  if (String.fromCharCode(...b.slice(8, 12)) === "WEBP") {
    const chunk = String.fromCharCode(...b.slice(12, 16));
    if (chunk === "VP8X") return { w: le24(24) + 1, h: le24(27) + 1 };
    if (chunk === "VP8L") {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 ") return { w: le16(26) & 0x3fff, h: le16(28) & 0x3fff };
    return null;
  }
  try {
    // SVGA 2.x: MovieEntity.params (field 2) holds viewBoxWidth (field 1) and viewBoxHeight (field 2) as floats.
    const m = new Uint8Array(inflateSync(b));
    const varint = (i: number) => {
      let v = 0, shift = 0, x;
      do { x = m[i++]!; v += (x & 0x7f) * 2 ** shift; shift += 7; } while (x & 0x80);
      return [v, i] as const;
    };
    for (let i = 0; i < m.length; ) {
      const [key, a] = varint(i);
      const field = key >> 3, type = key & 7;
      if (type === 2) {
        const [len, start] = varint(a);
        if (field === 2) {
          const view = new DataView(m.buffer, m.byteOffset + start, len);
          let w = 0, h = 0;
          for (let j = 0; j < len; ) {
            const k = view.getUint8(j);
            if ((k & 7) === 5) {
              const f = view.getFloat32(j + 1, true);
              if (k >> 3 === 1) w = f;
              if (k >> 3 === 2) h = f;
              j += 5;
            } else if ((k & 7) === 0) { j++; while (view.getUint8(j++) & 0x80); } else break;
          }
          return w > 0 && h > 0 ? { w, h } : null;
        }
        i = start + len;
      } else if (type === 0) i = varint(a)[1];
      else if (type === 5) i = a + 4;
      else if (type === 1) i = a + 8;
      else return null;
    }
  } catch {}
  return null;
}

// Badges: 100 high, as wide as the art (within 1:5 and 5:1); the picture is never cropped.
const badgeWidth = (size?: { w: number; h: number } | null) => (size ? Math.round(Math.min(5, Math.max(0.2, size.w / size.h)) * 100) : 100);
const badgeSvg = (image: string, w: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 100"><image href="/${image}" width="${w}" height="100" preserveAspectRatio="xMidYMid meet"/></svg>`;

// Badges uploaded before they kept their shape were squared and cropped to fill: redraw them from their picture.
// Runs at start; only touches those (a cropped square), so it's a no-op once done.
export async function repairBadgeShapes() {
  const rows = await db.select({ id: badges.id, svg: badges.svg }).from(badges).where(sql`${badges.svg} like '%preserveAspectRatio="xMidYMid slice"%' and ${badges.svg} like '%href="/games/items/%'`);
  for (const r of rows) {
    const image = r.svg.match(/href="\/(games\/items\/[^"]+)"/)?.[1];
    if (!image) continue;
    const file = Bun.file(join(ITEM_FILES_DIR(), image.split("/").pop()!));
    if (!(await file.exists())) continue;
    await db.update(badges).set({ svg: badgeSvg(image, badgeWidth(await artSize(file))) }).where(eq(badges.id, r.id));
  }
  return rows.length;
}

// The app draws badges and frames as SVG: an uploaded picture goes in as an <image> (the app adds its server address
// to the relative link). Frames use a 200-unit box with the photo in the middle 70%; badges a square.
const imageSvg = (path: string, w: number, h = w) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><image href="/${path}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/></svg>`;

export type ItemInput = {
  kind: ItemKind;
  name: string;
  description?: string;
  image?: File | null;
  svga?: File | null;
  bubble?: { from: string; to: string; border: string; text: string };
  edge?: number; // profile cards: where the card's top edge crosses the art, % from its top
  enabled?: boolean;
  forPrize?: boolean;
  forMall?: boolean;
  internal?: boolean; // never a prize or in the Mall: wins over forPrize/forMall
  mall?: { price: number | null; days: number | null };
  lockedArt?: File | null; // seat skins: the locked seat's own art (an SVGA or a picture) // Mall price in coins (null = not for sale) and days it lasts (null = forever)
  minSvip?: number; // an SVIP item (admin panel > SVIP): free to wear from this tier up, never owned
  // Room backgrounds: who may use it. everyone; from a level; from an SVIP tier; or owned only (prizes, Mall).
  access?: { who: "everyone" | "level" | "svip" | "owned"; at: number };
  isDefault?: boolean; // room backgrounds: every room's background until its owner picks one (one at a time)
};

// Everything the panel can pick from, newest first within each kind.
export async function listItems() {
  const [b, c] = await Promise.all([
    db.select().from(badges).orderBy(desc(badges.createdAt)),
    db.select().from(cosmetics).where(or(eq(cosmetics.exclusive, true), eq(cosmetics.kind, "ROOM_BACKGROUND"))).orderBy(desc(cosmetics.createdAt)),
  ]);
  const flags = (x: { forPrize: boolean; forMall: boolean; internal: boolean; enabled: boolean }) => ({ forPrize: x.forPrize, forMall: x.forMall, internal: x.internal, enabled: x.enabled });
  return [
    ...b.map((x) => ({ kind: x.kind as ItemKind, id: x.id, name: x.name, description: x.description, svg: x.svg, svga: x.svga, style: null, ...flags(x) })),
    ...c.map((x) => ({ kind: x.kind as ItemKind, id: x.id, name: x.name, description: "", svg: x.svg, svga: x.svga, style: x.style, mallPrice: x.mallPrice, mallDays: x.mallDays, exclusive: x.exclusive, minLevel: x.minLevel, minSvip: x.minSvip, isDefault: x.isDefault, ...flags(x) })),
  ];
}

// Gifts that can go into someone's Bag as a prize or grant (every enabled gift), shaped like items for the panel's
// prize pickers (kind GIFT; svg is the gift's picture).
export const giftOptions = () =>
  db
    .select({ id: giftCatalog.id, name: giftCatalog.name, svg: sql<string>`coalesce(${giftCatalog.svg}, '')`, svga: sql<string | null>`null`, coinPrice: giftCatalog.coinPrice })
    .from(giftCatalog)
    .where(eq(giftCatalog.enabled, true))
    .orderBy(asc(giftCatalog.coinPrice))
    .then((rows) => rows.map((g) => ({ ...g, kind: "GIFT" as const, enabled: true, forPrize: true, name: `${g.name} (${g.coinPrice.toLocaleString("en-IN")} coins)` })));

// Internal-only items can't also be prizes or Mall items.
// A room background's "who may use it" as columns: owned only is an exclusive item (prizes, Mall); the rest are free
// to use from a level or an SVIP tier (0 = everyone).
const accessCols = (a: ItemInput["access"]) => ({
  exclusive: a?.who === "owned",
  minLevel: a?.who === "level" ? a.at : 0,
  minSvip: a?.who === "svip" ? a.at : 0,
});
const placement = (i: Pick<ItemInput, "forPrize" | "forMall" | "internal">) =>
  i.internal ? { internal: true, forPrize: false, forMall: false } : { internal: false, forPrize: !!i.forPrize, forMall: !!i.forMall };

export async function createItem(i: ItemInput) {
  const art = await artwork(i);
  const id = randomUUID();
  if (i.kind === "BADGE" || i.kind === "MEDAL") {
    if (!art.svg && !art.svga) throw new AppError("FILE_REQUIRED", 400, `Upload the ${i.kind === "MEDAL" ? "medal" : "badge"}'s image or animation`);
    await db.insert(badges).values({ id, kind: i.kind, name: i.name, description: i.description ?? "", svg: art.svg ?? "", svga: art.svga ?? null, ...placement(i), sortOrder: 1000 });
  } else {
    if (i.kind === "AVATAR_FRAME" && !art.svg && !art.svga) throw new AppError("FILE_REQUIRED", 400, "Upload the frame's image or animation");
    if ((i.kind === "CARD_DECOR" || i.kind === "ENTRY_EFFECT" || i.kind === "SEAT_SKIN") && !art.svg && !art.svga) throw new AppError("FILE_REQUIRED", 400, "Upload its artwork (SVGA, PNG or WebP)");
    if (i.kind === "CHAT_BUBBLE" && !i.bubble) throw new AppError("VALIDATION_ERROR", 400, "Pick the bubble's colours");
    if (i.kind === "ROOM_BACKGROUND" && !art.svga) throw new AppError("FILE_REQUIRED", 400, "Upload the background picture (JPEG, PNG or WebP)");
    const who = i.kind === "ROOM_BACKGROUND" ? { ...accessCols(i.access), isDefault: !!i.isDefault } : { exclusive: !i.minSvip, minSvip: i.minSvip ?? 0 };
    if (i.kind === "ROOM_BACKGROUND" && i.isDefault) await db.update(cosmetics).set({ isDefault: false }).where(eq(cosmetics.kind, "ROOM_BACKGROUND"));
    await db.insert(cosmetics).values({ id, kind: i.kind, name: i.name, svg: art.svg ?? "", svga: art.svga ?? null, style: await itemStyle(i), ...who, ...placement(i), ...(i.mall && { mallPrice: i.mall.price, mallDays: i.mall.days }), sortOrder: 1000 });
  }
  return id;
}

export async function updateItem(kind: ItemKind, id: string, i: Omit<ItemInput, "kind">) {
  if (kind === "ROOM_BACKGROUND" && i.isDefault) await db.update(cosmetics).set({ isDefault: false }).where(and(eq(cosmetics.kind, "ROOM_BACKGROUND"), ne(cosmetics.id, id))); // one default
  const art = await artwork({ ...i, kind });
  const files: { svg?: string; svga?: string } = { ...(art.svg && { svg: art.svg }), ...(art.svga && { svga: art.svga }) };
  // A profile card uploaded before cards kept their shape: read it from its stored animation when it's next saved.
  if (kind === "CARD_DECOR" && !art.svg && !art.svga) {
    const [row] = await db.select({ svg: cosmetics.svg, svga: cosmetics.svga }).from(cosmetics).where(eq(cosmetics.id, id));
    if (row?.svga?.startsWith("games/items/") && !row.svg.includes("viewBox")) {
      const size = await artSize(Bun.file(join(ITEM_FILES_DIR(), row.svga.slice("games/items/".length))));
      if (size) files.svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size.w} ${size.h}"/>`;
    }
  }
  const flags = i.forPrize !== undefined || i.forMall !== undefined || i.internal !== undefined ? placement(i) : {};
  const rows =
    kind === "BADGE" || kind === "MEDAL"
      ? await db
          .update(badges)
          .set({ name: i.name, ...(i.description !== undefined && { description: i.description }), ...(i.enabled !== undefined && { enabled: i.enabled }), ...flags, ...files })
          .where(and(eq(badges.id, id), eq(badges.kind, kind)))
          .returning({ id: badges.id })
      : await db
          .update(cosmetics)
          .set({ name: i.name, ...(kind === "ROOM_BACKGROUND" && i.access && accessCols(i.access)), ...(kind === "ROOM_BACKGROUND" && i.isDefault !== undefined && { isDefault: i.isDefault }), ...(i.enabled !== undefined && { enabled: i.enabled }), ...(i.bubble && { style: bubbleStyle({ ...i, kind }) }), ...(kind === "CARD_DECOR" && i.edge !== undefined && { style: { edge: i.edge } }), ...(kind === "SEAT_SKIN" && i.lockedArt && { style: (await lockedStyle({ kind, lockedArt: i.lockedArt }))! }), ...(i.mall && { mallPrice: i.mall.price, mallDays: i.mall.days }), ...flags, ...files })
          .where(and(eq(cosmetics.id, id), eq(cosmetics.kind, kind)))
          .returning({ id: cosmetics.id });
  if (!rows.length) throw new AppError("NOT_FOUND", 404, "No such item");
}

// Delete a room background for good: rooms using it go back to the default, owners lose it (Mall buyers too), and an
// event still offering it skips it at payout. Other kinds can only be hidden (they're worn in more places).
// Returns the rooms that were using it, so they can be told.
export async function deleteBackground(id: string) {
  return db.transaction(async (tx) => {
    const used = await tx.update(rooms).set({ backgroundItemId: null }).where(eq(rooms.backgroundItemId, id)).returning({ id: rooms.id });
    await tx.delete(userCosmetics).where(eq(userCosmetics.cosmeticId, id));
    const gone = await tx.delete(cosmetics).where(and(eq(cosmetics.id, id), eq(cosmetics.kind, "ROOM_BACKGROUND"))).returning({ id: cosmetics.id });
    if (!gone.length) throw new AppError("NOT_FOUND", 404, "No such background");
    return used.map((r) => r.id);
  });
}

// The item's files, sorted by what each really is: an SVGA chosen as the picture is used as the animation, and a
// picture chosen as the animation is used as the picture.
async function artwork(i: ItemInput) {
  const files = [i.image, i.svga].filter((f): f is File => !!f && f.size > 0);
  const kinds = await Promise.all(files.map(fileType));
  const pic = files.find((_, k) => kinds[k] !== "svga");
  const anim = files.find((_, k) => kinds[k] === "svga");
  const image = pic ? await saveItemFile(pic, "image") : null;
  const svga = anim ? await saveItemFile(anim, "svga") : null;
  if (i.kind === "ROOM_BACKGROUND") {
    // A full-screen picture behind the room: kept as the file (the app shows it like an owner's photo). No SVGA.
    if (svga) throw new AppError("BAD_MEDIA", 400, "Room backgrounds are pictures (JPEG, PNG or WebP), not SVGA");
    return { svg: null, svga: image };
  }
  const box = { AVATAR_FRAME: [200, 200], CARD_DECOR: [400, 160], CHAT_BUBBLE: [44, 26], BADGE: [100, 100], MEDAL: [100, 100], ENTRY_EFFECT: [100, 100], SEAT_SKIN: [100, 100] }[i.kind] as [number, number];
  if (i.kind === "BADGE" || i.kind === "MEDAL") {
    // Badges and medals keep their own shape (often wide): 100 high, as wide as the art; the picture is never cropped.
    const size = (pic && (await artSize(pic))) || (anim && (await artSize(anim)));
    const w = badgeWidth(size);
    const svg = image
      ? badgeSvg(image, w)
      : svga
        ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 100"/>` // only carries the shape
        : null;
    return { svg, svga };
  }
  if (i.kind === "CARD_DECOR") {
    // Profile cards keep their own shape: the app lays the art over the card's top edge at its true size, never
    // stretched. An SVGA-only card still gets an empty drawing that carries the shape.
    const size = (anim && (await artSize(anim))) || (pic && (await artSize(pic)));
    const [w, h] = size ? [size.w, size.h] : box;
    return { svg: image ? imageSvg(image, w, h) : svga ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"/>` : null, svga };
  }
  return { svg: image ? imageSvg(image, ...box) : null, svga };
}
const bubbleStyle = (i: ItemInput) => (i.bubble ? { gradient: [i.bubble.from, i.bubble.to], border: i.bubble.border, text: i.bubble.text } : null);
const itemStyle = async (i: ItemInput) => bubbleStyle(i) ?? (i.kind === "CARD_DECOR" && i.edge !== undefined ? { edge: i.edge } : await lockedStyle(i));
// A seat skin's locked-seat art, saved as whatever it really is (an SVGA plays; a picture shows).
const lockedStyle = async (i: Pick<ItemInput, "kind" | "lockedArt">) =>
  i.kind === "SEAT_SKIN" && i.lockedArt ? { locked: await saveItemFile(i.lockedArt, (await fileType(i.lockedArt)) === "svga" ? "svga" : "image") } : null;

// Names and art for the items prizes mention, for the event page and the panel (missing ones are skipped).
export async function itemLabels(ids: { badges: string[]; items: string[] }) {
  const [b, c] = await Promise.all([
    ids.badges.length ? db.select({ id: badges.id, name: badges.name, svg: badges.svg, svga: badges.svga, kind: badges.kind }).from(badges).where(inArray(badges.id, ids.badges)) : [],
    ids.items.length ? db.select({ id: cosmetics.id, kind: cosmetics.kind, name: cosmetics.name, svg: cosmetics.svg, svga: cosmetics.svga }).from(cosmetics).where(inArray(cosmetics.id, ids.items)) : [],
  ]);
  return { badges: Object.fromEntries(b.map((x) => [x.id, x])), items: Object.fromEntries(c.map((x) => [x.id, x])) };
}

// ---------- granting ----------

// Give one prize item. Owning the same item again keeps whichever expiry is later (forever beats any date).
export async function grantItem(userId: string, item: RewardItem, source: string) {
  switch (item.type) {
    case "COINS":
      return; // coins go through the wallet with the payout (services/events.ts)
    case "BADGE":
      await grantBadge(userId, item.id, item.days);
      return;
    case "ITEM": {
      const [c] = await db.select({ id: cosmetics.id }).from(cosmetics).where(eq(cosmetics.id, item.id));
      if (!c) throw new AppError("COSMETIC_NOT_FOUND", 404);
      const expiresAt = until(item.days);
      await db
        .insert(userCosmetics)
        .values({ userId, cosmeticId: item.id, expiresAt })
        .onConflictDoUpdate({
          target: [userCosmetics.userId, userCosmetics.cosmeticId],
          set: { grantedAt: now(), expiresAt: expiresAt === null ? null : sql`case when ${userCosmetics.expiresAt} is null then null else greatest(${userCosmetics.expiresAt}, ${expiresAt}) end` },
        });
      return;
    }
    case "SVIP":
      await db.insert(svipGrants).values({ userId, tier: item.tier, expiresAt: until(item.days)!, source });
      return;
    case "GIFT": {
      const [g] = await db.select({ id: giftCatalog.id }).from(giftCatalog).where(eq(giftCatalog.id, item.id));
      if (!g) throw new AppError("GIFT_NOT_FOUND", 404);
      await db
        .insert(giftBag)
        .values({ userId, giftId: item.id, count: item.count })
        .onConflictDoUpdate({ target: [giftBag.userId, giftBag.giftId], set: { count: sql`${giftBag.count} + ${item.count}`, updatedAt: now() } });
      return;
    }
    case "SPECIAL_ID":
      await db.insert(specialIdVouchers).values({ userId, days: item.days, claimBy: until(30)!, source });
      return;
  }
}

// The SVIP perk: one 30-day Special ID voucher per month (India time), however many recharges follow.
export async function giveSvipId(userId: string) {
  const source = `svip:${new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7)}`;
  const [had] = await db
    .select({ id: specialIdVouchers.id })
    .from(specialIdVouchers)
    .where(and(eq(specialIdVouchers.userId, userId), eq(specialIdVouchers.source, source)));
  if (!had) await grantItem(userId, { type: "SPECIAL_ID", days: 30 }, source);
}

// ---------- what I own ----------

const live = (col: typeof userCosmetics.expiresAt) => or(isNull(col), gt(col, sql`now()`));

export const ownedCosmetics = (userId: string) =>
  db
    .select({ id: cosmetics.id, kind: cosmetics.kind, name: cosmetics.name, svg: cosmetics.svg, svga: cosmetics.svga, style: cosmetics.style, expiresAt: userCosmetics.expiresAt })
    .from(userCosmetics)
    .innerJoin(cosmetics, eq(cosmetics.id, userCosmetics.cosmeticId))
    .where(and(eq(userCosmetics.userId, userId), eq(cosmetics.enabled, true), live(userCosmetics.expiresAt)))
    .orderBy(asc(cosmetics.kind), desc(userCosmetics.grantedAt));

export async function ownsCosmetic(userId: string, cosmeticId: string) {
  const [row] = await db
    .select({ id: userCosmetics.cosmeticId })
    .from(userCosmetics)
    .where(and(eq(userCosmetics.userId, userId), eq(userCosmetics.cosmeticId, cosmeticId), live(userCosmetics.expiresAt)));
  return !!row;
}

// Vouchers still to use, and ones whose pick is waiting for approval (`specialId` set = asked for, not yet theirs).
export const openVouchers = (userId: string) =>
  db
    .select({ id: specialIdVouchers.id, days: specialIdVouchers.days, claimBy: specialIdVouchers.claimBy, specialId: specialIdVouchers.specialId })
    .from(specialIdVouchers)
    .where(
      and(
        eq(specialIdVouchers.userId, userId),
        isNull(specialIdVouchers.approvedAt),
        or(isNotNull(specialIdVouchers.usedAt), gt(specialIdVouchers.claimBy, sql`now()`)),
      ),
    )
    .orderBy(asc(specialIdVouchers.claimBy));

const waiting = and(isNotNull(specialIdVouchers.usedAt), isNull(specialIdVouchers.approvedAt));

// Use a voucher: ask for an ID (4-6 letters/digits, not anyone else's, not asked for by someone else). It becomes theirs
// only when the owner approves it (approveSpecialId).
export async function claimSpecialId(userId: string, voucherId: string, raw: string) {
  const specialId = normalizeSpecialId(raw);
  if (!/^[A-Z0-9]{4,6}$/.test(specialId)) throw new AppError("BAD_SPECIAL_ID", 400, "Special ID must be 4-6 letters or numbers");
  const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.specialId, specialId));
  const [asked] = await db.select({ id: specialIdVouchers.id }).from(specialIdVouchers).where(and(waiting, eq(specialIdVouchers.specialId, specialId)));
  if (owner || asked) throw new AppError("SPECIAL_ID_TAKEN", 409, "That Special ID belongs to someone else. Try another.");
  const [v] = await db
    .update(specialIdVouchers)
    .set({ usedAt: now(), specialId })
    .where(and(eq(specialIdVouchers.id, voucherId), eq(specialIdVouchers.userId, userId), isNull(specialIdVouchers.usedAt), gt(specialIdVouchers.claimBy, sql`now()`)))
    .returning();
  if (!v) throw new AppError("VOUCHER_NOT_FOUND", 404, "This voucher was used or has expired");
  return { specialId, pending: true, expiresAt: null };
}

// How many picks wait for approval (the panel's sidebar count).
export const specialIdWaitingCount = () => db.$count(specialIdVouchers, waiting);

// Admin panel > Special IDs: picks waiting for approval, oldest first.
export const specialIdRequests = () =>
  db
    .select({ id: specialIdVouchers.id, specialId: specialIdVouchers.specialId, days: specialIdVouchers.days, source: specialIdVouchers.source, askedAt: specialIdVouchers.usedAt, userId: users.id, displayName: users.displayName, publicId: users.publicId, currentSpecialId: users.specialId })
    .from(specialIdVouchers)
    .innerJoin(users, eq(users.id, specialIdVouchers.userId))
    .where(waiting)
    .orderBy(asc(specialIdVouchers.usedAt));

const inbox = (userId: string, actor: User, title: string, body: string) =>
  db.insert(notices).values({ title, body, startsAt: now(), endsAt: until(30)!, published: true, inInbox: true, userId, createdBy: actor.id });

// Approve: the ID becomes theirs for the voucher's days, counted from now. Reject: the voucher goes back to them to pick
// again (at least a week to do it), with the reason in their inbox.
export async function decideSpecialId(actor: User, voucherId: string, approve: boolean, note: string | null) {
  try {
    const v = await db.transaction(async (tx) => {
      const [v] = await tx
        .update(specialIdVouchers)
        .set(
          approve
            ? { approvedAt: now(), decidedBy: actor.id }
            : { usedAt: null, specialId: null, decidedBy: actor.id, claimBy: sql`greatest(${specialIdVouchers.claimBy}, now() + interval '7 days')` },
        )
        .where(and(eq(specialIdVouchers.id, voucherId), waiting))
        .returning({ userId: specialIdVouchers.userId, days: specialIdVouchers.days, specialId: specialIdVouchers.specialId });
      if (!v) throw new AppError("NOT_FOUND", 404, "This request was already decided");
      if (approve) await tx.update(users).set({ specialId: v.specialId, specialIdExpiresAt: until(v.days), updatedAt: now() }).where(eq(users.id, v.userId));
      return v;
    });
    if (approve) await inbox(v.userId, actor, "Special ID approved", `Your Special ID is now ${v.specialId}.${v.days ? ` It lasts ${v.days} days.` : ""}`);
    else await inbox(v.userId, actor, "Pick another Special ID", `Your Special ID request wasn't approved.${note ? `\n\n${note}` : ""}\n\nYour voucher is back in My items: pick another one.`);
    return { ok: true };
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("SPECIAL_ID_TAKEN", 409, "Someone else has this Special ID now. Reject it so they can pick another.");
    throw e;
  }
}

// ---------- expiry ----------

// Every minute: take off prize items whose ownership ran out, profile cards worn without owning one or an SVIP tier
// item, and remove Special IDs whose time is up.
export async function sweepExpired() {
  const lapsed = (col: typeof users.avatarFrameId | typeof users.cardDecorId | typeof users.chatBubbleId | typeof users.entryEffectId | typeof users.seatSkinId) =>
    sql`${col} is not null and ${col} in (select id from cosmetics where exclusive)
      and not exists (select 1 from user_cosmetics uc where uc.user_id = ${users.id} and uc.cosmetic_id = ${col} and (uc.expires_at is null or uc.expires_at > now()))`;
  await db.update(users).set({ avatarFrameId: null }).where(lapsed(users.avatarFrameId));
  await db.update(users).set({ cardDecorId: null }).where(lapsed(users.cardDecorId));
  await db
    .update(users)
    .set({ cardDecorId: null })
    .where(sql`${users.cardDecorId} in (select id from cosmetics where min_svip = 0)
      and not exists (select 1 from user_cosmetics uc where uc.user_id = ${users.id} and uc.cosmetic_id = ${users.cardDecorId} and (uc.expires_at is null or uc.expires_at > now()))`);
  await db.update(users).set({ chatBubbleId: null }).where(lapsed(users.chatBubbleId));
  await db.update(users).set({ entryEffectId: null }).where(lapsed(users.entryEffectId));
  await db.update(users).set({ seatSkinId: null }).where(lapsed(users.seatSkinId));
  await db.update(users).set({ specialId: null, specialIdExpiresAt: null }).where(and(isNotNull(users.specialIdExpiresAt), lte(users.specialIdExpiresAt, sql`now()`)));
}

export const runItemSweep = (ms = 60_000) => setInterval(() => sweepExpired().catch((e) => console.error(JSON.stringify({ level: "error", msg: "item-sweep-failed", err: String(e) }))), ms);

// ---------- direct grants (owner) ----------

const KIND_NAME: Record<string, string> = { AVATAR_FRAME: "frame", CARD_DECOR: "profile card", CHAT_BUBBLE: "chat bubble", ENTRY_EFFECT: "entry effect", SEAT_SKIN: "seat skin", ROOM_BACKGROUND: "room background" };
// "5,000 coins + Gold ring frame (30 days) + Special ID of your choice".
export async function itemsText(items: RewardItem[]) {
  const L = await itemLabels({ badges: items.flatMap((i) => (i.type === "BADGE" ? [i.id] : [])), items: items.flatMap((i) => (i.type === "ITEM" ? [i.id] : [])) });
  const giftIds = items.flatMap((i) => (i.type === "GIFT" ? [i.id] : []));
  const gifts = new Map(giftIds.length ? (await db.select({ id: giftCatalog.id, name: giftCatalog.name }).from(giftCatalog).where(inArray(giftCatalog.id, giftIds))).map((g) => [g.id, g.name]) : []);
  const d = (n: number | null) => (n ? ` (${n} days)` : "");
  return items
    .map((i) =>
      i.type === "COINS"
        ? `${i.amount.toLocaleString("en-IN")} coins`
        : i.type === "BADGE"
          ? `${L.badges[i.id]?.name ?? "A"} ${L.badges[i.id]?.kind === "MEDAL" ? "medal" : "badge"}${d(i.days)}`
          : i.type === "ITEM"
            ? `${L.items[i.id]?.name ?? "An"} ${KIND_NAME[L.items[i.id]?.kind ?? ""] ?? "item"}${d(i.days)}`
            : i.type === "SPECIAL_ID"
              ? `a Special ID of your choice${d(i.days)}`
              : i.type === "GIFT"
                ? `${i.count}× ${gifts.get(i.id) ?? "gift"} in your Bag`
                : `SVIP${i.tier} for ${i.days} days`,
    )
    .join(" + ");
}

// The owner gives coins and/or items to one person, with a reason: coins go to the wallet with the grant record in one
// transaction, then each item is granted; the person gets a message in their inbox (Notices). Logged in admin_grants.
export async function giveToUser(actor: User, userId: string, items: RewardItem[], reason: string) {
  const coins = items.reduce((n, i) => n + (i.type === "COINS" ? i.amount : 0), 0);
  const grant = await db.transaction(async (tx) => {
    const [g] = await tx.insert(adminGrants).values({ userId, items, reason, grantedBy: actor.id }).returning();
    if (coins > 0) {
      await tx.insert(walletAccounts).values({ userId, balance: 0 }).onConflictDoNothing();
      await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${coins}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, userId));
      await tx.insert(walletLedger).values({ userId, entryType: "ADMIN_GRANT", amount: coins, referenceType: "ADMIN_GRANT", referenceId: String(g!.id) });
    }
    return g!;
  });
  const failures: string[] = [];
  for (const item of items) if (item.type !== "COINS") await grantItem(userId, item, `grant:${grant.id}`).catch(() => failures.push(item.type.toLowerCase()));
  if (failures.length) await db.update(adminGrants).set({ failures }).where(eq(adminGrants.id, grant.id));
  const now = new Date();
  await db.insert(notices).values({
    title: "A gift from VoyaLive",
    body: `You received ${await itemsText(items)}.\n\n${reason}\n\nCoins are in your wallet; frames, bubbles and effects are in My items; gifts are in the gift box's Bag.`,
    startsAt: now,
    endsAt: new Date(now.getTime() + 365 * 86_400_000),
    published: true,
    inInbox: true,
    userId,
    createdBy: actor.id,
  });
  return { id: grant.id, failures };
}

// Take back a direct grant: coins back from the wallet (what's left of them; the wallet never goes below 0), badges and
// items removed (and unequipped), the grant's SVIP time ended, its Special ID voucher withdrawn (or the ID claimed with
// it removed). The grant is claimed first, so it's revoked only once.
export async function revokeGrant(actor: User, grantId: number) {
  const [g] = await db.select().from(adminGrants).where(eq(adminGrants.id, grantId));
  if (!g) throw new AppError("NOT_FOUND", 404, "No such grant");
  const coins = g.items.reduce((n, i) => n + (i.type === "COINS" ? i.amount : 0), 0);
  const taken = await db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(adminGrants)
      .set({ revokedAt: now(), revokedBy: actor.id })
      .where(and(eq(adminGrants.id, grantId), isNull(adminGrants.revokedAt)))
      .returning({ id: adminGrants.id });
    if (!claimed) throw new AppError("ALREADY_REVOKED", 409, "This grant was already revoked");
    let back = 0;
    if (coins > 0) {
      const [w] = await tx.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, g.userId)).for("update");
      back = Math.min(coins, w?.balance ?? 0);
      if (back > 0) {
        await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} - ${back}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, g.userId));
        await tx.insert(walletLedger).values({ userId: g.userId, entryType: "ADMIN_REVOKE", amount: -back, referenceType: "ADMIN_GRANT", referenceId: String(grantId) });
      }
    }
    await tx.update(adminGrants).set({ revokedCoins: back }).where(eq(adminGrants.id, grantId));
    return back;
  });
  const source = `grant:${grantId}`;
  for (const item of g.items) {
    if (item.type === "BADGE") await revokeBadge(g.userId, item.id);
    else if (item.type === "ITEM") await db.delete(userCosmetics).where(and(eq(userCosmetics.userId, g.userId), eq(userCosmetics.cosmeticId, item.id)));
    else if (item.type === "GIFT") // what's still unsent of them; sent ones stay sent
      await db.update(giftBag).set({ count: sql`greatest(${giftBag.count} - ${item.count}, 0)`, updatedAt: now() }).where(and(eq(giftBag.userId, g.userId), eq(giftBag.giftId, item.id)));
    else if (item.type === "SVIP") await db.delete(svipGrants).where(and(eq(svipGrants.userId, g.userId), eq(svipGrants.source, source)));
    else if (item.type === "SPECIAL_ID") {
      const vouchers = await db.delete(specialIdVouchers).where(and(eq(specialIdVouchers.userId, g.userId), eq(specialIdVouchers.source, source))).returning();
      for (const v of vouchers)
        if (v.specialId) await db.update(users).set({ specialId: null, specialIdExpiresAt: null, updatedAt: now() }).where(and(eq(users.id, g.userId), eq(users.specialId, v.specialId)));
    }
  }
  await sweepExpired(); // takes off anything they were wearing that they no longer own
  return { coinsTaken: taken, coinsShort: coins - taken };
}

// Staff take coins and/or one badge or item back from someone (e.g. sent by mistake), with a reason. Coins must all be
// there (the wallet never goes below 0); the item must be owned. Logged in admin_deductions; the person is told in Notices.
export async function deductFromUser(actor: User, userId: string, d: { coins: number; badgeId: string | null; cosmeticId: string | null; reason: string }) {
  if (!d.coins && !d.badgeId && !d.cosmeticId) throw new AppError("NOTHING_TO_DEDUCT", 400, "Enter coins or pick an item to take back");
  const what = await db.transaction(async (tx) => {
    const [row] = await tx.insert(adminDeductions).values({ userId, ...d, deductedBy: actor.id }).returning({ id: adminDeductions.id });
    if (d.coins > 0) {
      const [w] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} - ${d.coins}`, version: sql`${walletAccounts.version} + 1` })
        .where(and(eq(walletAccounts.userId, userId), gte(walletAccounts.balance, d.coins)))
        .returning({ id: walletAccounts.userId });
      if (!w) {
        const [have] = await tx.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId));
        throw new AppError("NOT_ENOUGH_COINS", 409, `They only have ${(have?.balance ?? 0).toLocaleString("en-IN")} coins. Nothing was taken.`);
      }
      await tx.insert(walletLedger).values({ userId, entryType: "ADMIN_DEDUCT", amount: -d.coins, referenceType: "ADMIN_DEDUCT", referenceId: String(row!.id) });
    }
    const gone = (n: number) => {
      if (!n) throw new AppError("NOT_OWNED", 409, "They don't own that item anymore. Nothing was taken.");
    };
    if (d.badgeId) gone((await tx.delete(userBadges).where(and(eq(userBadges.userId, userId), eq(userBadges.badgeId, d.badgeId))).returning()).length);
    if (d.cosmeticId) gone((await tx.delete(userCosmetics).where(and(eq(userCosmetics.userId, userId), eq(userCosmetics.cosmeticId, d.cosmeticId))).returning()).length);
    const L = await itemLabels({ badges: d.badgeId ? [d.badgeId] : [], items: d.cosmeticId ? [d.cosmeticId] : [] });
    return [
      d.coins ? `${d.coins.toLocaleString("en-IN")} coins` : "",
      d.badgeId ? `${L.badges[d.badgeId]?.name ?? "A"} ${L.badges[d.badgeId]?.kind === "MEDAL" ? "medal" : "badge"}` : "",
      d.cosmeticId ? `${L.items[d.cosmeticId]?.name ?? "An"} ${KIND_NAME[L.items[d.cosmeticId]?.kind ?? ""] ?? "item"}` : "",
    ].filter(Boolean).join(" + ");
  });
  // Unequip it if worn (the sweep only covers exclusive items). Pinned badges they no longer own already stop showing.
  if (d.cosmeticId) {
    const off = (col: AnyColumn) => sql`case when ${col} = ${d.cosmeticId} then null else ${col} end`;
    await db.update(users).set({ avatarFrameId: off(users.avatarFrameId), cardDecorId: off(users.cardDecorId), chatBubbleId: off(users.chatBubbleId), entryEffectId: off(users.entryEffectId), seatSkinId: off(users.seatSkinId) }).where(eq(users.id, userId));
  }
  await inbox(userId, actor, "Removed from your account", `${what} was taken back from your account.\n\n${d.reason}`);
  return { taken: what };
}

// Who owns what (admin panel > Users): live badges and items for these users, so staff can pick one to take back.
export async function ownedByUsers(userIds: string[]) {
  if (!userIds.length) return new Map<string, { badges: { id: string; name: string; kind: string; expiresAt: Date | null }[]; items: { id: string; name: string; kind: string; expiresAt: Date | null }[] }>();
  const [b, c] = await Promise.all([
    db.select({ userId: userBadges.userId, id: badges.id, name: badges.name, kind: badges.kind, expiresAt: userBadges.expiresAt }).from(userBadges).innerJoin(badges, eq(badges.id, userBadges.badgeId))
      .where(and(inArray(userBadges.userId, userIds), or(isNull(userBadges.expiresAt), gt(userBadges.expiresAt, sql`now()`)))),
    db.select({ userId: userCosmetics.userId, id: cosmetics.id, name: cosmetics.name, kind: cosmetics.kind, expiresAt: userCosmetics.expiresAt }).from(userCosmetics).innerJoin(cosmetics, eq(cosmetics.id, userCosmetics.cosmeticId))
      .where(and(inArray(userCosmetics.userId, userIds), live(userCosmetics.expiresAt))),
  ]);
  const out = new Map(userIds.map((id) => [id, { badges: [] as (typeof b)[number][], items: [] as { id: string; name: string; kind: string; expiresAt: Date | null }[] }]));
  for (const x of b) out.get(x.userId)!.badges.push(x);
  for (const x of c) out.get(x.userId)!.items.push({ ...x, kind: KIND_NAME[x.kind] ?? x.kind });
  return out;
}

export const recentGrants = () =>
  db
    .select({ id: adminGrants.id, items: adminGrants.items, reason: adminGrants.reason, failures: adminGrants.failures, createdAt: adminGrants.createdAt, revokedAt: adminGrants.revokedAt, revokedCoins: adminGrants.revokedCoins, userId: adminGrants.userId, userName: users.displayName, publicId: users.publicId, by: sql<string | null>`(select display_name from users g where g.id = ${adminGrants.grantedBy})` })
    .from(adminGrants)
    .innerJoin(users, eq(users.id, adminGrants.userId))
    .orderBy(desc(adminGrants.id))
    .limit(100);
