import { Hono } from "hono";
import * as flying from "../services/flying";
import { z } from "zod";
import { json, requireAuth, schemas, type Env } from "../http";
import { config } from "../config";
import * as chat from "../services/chat";
import * as pockets from "../services/luckyPocket";
import * as gifts from "../services/gifts";
import * as diamonds from "../services/diamonds";
import * as cash from "../services/cash";
import * as recharge from "../services/recharge";
import * as live from "../services/live";
import * as ludo from "../services/ludo";
import * as pool from "../services/pool";
import * as draw from "../services/draw";
import * as mafia from "../services/mafia";
import * as karaoke from "../services/karaoke";
import * as chess from "../services/chess";
import * as horn from "../services/hornClash";
import * as race from "../services/race";
import * as wheel from "../services/wheel";
import * as carrom from "../services/carrom";
import * as songs from "../services/songs";
import * as covers from "../services/covers";
import * as video from "../services/video";
import * as rooms from "../services/rooms";
import { assertCustomAllowed, backgroundsFor } from "../services/roomBackgrounds";
import { AppError } from "../lib/errors";
import { centsToPaise } from "../lib/money";
import { store } from "./posts";
import * as cashfree from "../services/cashfree";
import { maskHidden } from "../services/svip";
import { assertClean } from "../services/wordFilter";

export const roomRoutes = new Hono<Env>();
roomRoutes.use("*", requireAuth);

const roomId = (c: { req: { param: (k: "roomId") => string } }) => schemas.uuid.parse(c.req.param("roomId"));
const query = <T extends z.ZodType>(c: { req: { query: () => Record<string, string> } }, s: T) => s.parse(c.req.query());

const countryOf = (c: { req: { query: (k: string) => string | undefined } }) => z.string().regex(/^[A-Z]{2}$/).optional().parse(c.req.query("country") || undefined);
roomRoutes.get("/rooms", async (c) => {
  const q = query(c, schemas.page);
  const category = z.string().trim().max(30).optional().parse(c.req.query("category")) || undefined;
  return c.json(await rooms.listRooms(q.cursor, q.limit, "AUDIO", category, countryOf(c)));
});
// Home "Friends": rooms and live streams where people you follow are right now.
roomRoutes.get("/me/following/active", async (c) => c.json({ items: await rooms.friendsActivity(c.get("user").id) }));

roomRoutes.post("/rooms", async (c) => {
  const { visibility, ...input } = await json(c, schemas.createRoom);
  return c.json(await rooms.createRoom(c.get("user"), input), 201);
});

roomRoutes.get("/rooms/:roomId", async (c) => c.json(await rooms.getSnapshot(roomId(c))));
roomRoutes.get("/me/room", async (c) => c.json({ room: await rooms.getMyRoom(c.get("user")), coOwned: await rooms.coOwnedRooms(c.get("user")) }));
// Locked rooms need { password } (4 digits); no body is fine otherwise.
const joinBody = z.object({ password: z.string().regex(/^\d{4}$/).optional() });
roomRoutes.post("/rooms/:roomId/join", async (c) => {
  const { password } = joinBody.parse(await c.req.json().catch(() => ({})));
  return c.json(await rooms.joinRoom(c.get("user"), roomId(c), password));
});
roomRoutes.post("/rooms/:roomId/leave", async (c) => c.json(await rooms.leaveRoom(c.get("user"), roomId(c))));
roomRoutes.post("/rooms/:roomId/chat/clear", async (c) => c.json(await chat.clearChat(c.get("user"), roomId(c))));
roomRoutes.post("/rooms/:roomId/invite", async (c) => {
  const { userIds } = await json(c, z.object({ userIds: z.array(schemas.uuid).min(1).max(50) }));
  return c.json(await rooms.inviteFriends(c.get("user"), roomId(c), userIds));
});

roomRoutes.post("/rooms/:roomId/seat-count", async (c) => {
  const { seatCount } = await json(c, schemas.createRoom.pick({ seatCount: true }));
  return c.json(await rooms.setSeatCount(c.get("user"), roomId(c), seatCount));
});

// Room settings: any subset of these fields. Owner and admins only.
const settingsSchema = z
  .object({
    title: z.string().trim().min(1).max(60),
    background: z.enum(rooms.ROOM_BACKGROUNDS),
    backgroundItemId: z.string().min(1).max(64), // a picture from the admin panel (GET /rooms/:id/backgrounds)
    showEntry: z.boolean(),
    giftAnimations: z.boolean(),
    noScreenshots: z.boolean(),
    chatMuted: z.boolean(),
    adminsEditProfile: z.boolean(),
    adminsLock: z.boolean(),
    notice: z.string().trim().max(500),
    privacy: z.enum(["PUBLIC", "LOCKED", "PRIVATE"]),
    password: z.string().regex(/^\d{4}$/, "Password must be 4 digits"),
  })
  .partial();
roomRoutes.patch("/rooms/:roomId/settings", async (c) => {
  const b = await json(c, settingsSchema);
  await assertClean(c.get("user"), "ROOM", b.title, b.notice);
  return c.json(await rooms.updateSettings(c.get("user"), roomId(c), b));
});

// Room image: a JPEG/PNG upload (multipart "file"), stored like post photos and served from /v1/uploads.
roomRoutes.post("/rooms/:roomId/cover", async (c) => {
  const id = roomId(c);
  await rooms.assertCanEditProfile(id, c.get("user").id); // before storing anything
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  const { name } = await store(file, ["image"]);
  return c.json(await rooms.updateSettings(c.get("user"), id, { coverUrl: `/v1/uploads/${name}` }));
});

// The background pictures this room may use (for its owner: level, SVIP, owned items), locked ones with the reason,
// and whether its owner may upload their own photo. Owner and admins only.
roomRoutes.get("/rooms/:roomId/backgrounds", async (c) => {
  const id = roomId(c);
  await rooms.assertRoomAdmin(id, c.get("user").id);
  return c.json(await backgroundsFor((await rooms.getRoom(id)).hostUserId));
});

// Custom room background: a JPEG/PNG (multipart "file"). Owner and admins only; picking a preset afterwards replaces it.
roomRoutes.post("/rooms/:roomId/background", async (c) => {
  const id = roomId(c);
  await rooms.assertRoomAdmin(id, c.get("user").id); // before storing anything
  await assertCustomAllowed((await rooms.getRoom(id)).hostUserId); // own photos are for SVIP owners
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  const { name } = await store(file, ["image"]);
  return c.json(await rooms.updateSettings(c.get("user"), id, { backgroundUrl: `/v1/uploads/${name}` }));
});

// Charisma counter on (from zero) / off. Owner and admins only.
roomRoutes.post("/rooms/:roomId/charisma", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await rooms.setCharisma(c.get("user"), roomId(c), on));
});

// Who sent a seated person their charisma this session (room members).
roomRoutes.get("/rooms/:roomId/charisma/:userId", async (c) => {
  const id = roomId(c);
  await rooms.assertMember(id, c.get("user").id);
  const r = await rooms.charismaContributors(id, z.string().uuid().parse(c.req.param("userId")));
  return c.json({ ...r, contributors: await maskHidden(r.contributors, c.get("user").id) });
});

// Ludo mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/ludo", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await ludo.setMode(c.get("user"), roomId(c), on));
});

// 8 Ball Pool mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/pool", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await pool.setMode(c.get("user"), roomId(c), on));
});

// Draw & Guess mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/draw", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await draw.setMode(c.get("user"), roomId(c), on));
});

// Mafia mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/mafia", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await mafia.setMode(c.get("user"), roomId(c), on));
});

// Chess mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/chess", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await chess.setMode(c.get("user"), roomId(c), on));
});
roomRoutes.post("/rooms/:roomId/horn", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await horn.setMode(c.get("user"), roomId(c), on));
});
roomRoutes.post("/rooms/:roomId/race", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await race.setMode(c.get("user"), roomId(c), on));
});

// Wheel mode on / off (an open round is refunded; a spinning one must finish first). Owner and admins only.
roomRoutes.post("/rooms/:roomId/wheel", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await wheel.setMode(c.get("user"), roomId(c), on));
});

// Carrom mode on (opens a lobby) / off (ends any game). Owner and admins only.
roomRoutes.post("/rooms/:roomId/carrom", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await carrom.setMode(c.get("user"), roomId(c), on));
});

// Karaoke mode on (empty queue) / off (ends any song); `solo`: Solo mode (one stage). Owner and admins only.
roomRoutes.post("/rooms/:roomId/karaoke", async (c) => {
  const { on, solo } = await json(c, z.object({ on: z.boolean(), solo: z.boolean().optional() }));
  return c.json(await karaoke.setMode(c.get("user"), roomId(c), on, solo));
});

// The karaoke song library: search (title, artist, genre or voice word; genre/voice filters, offset for more), the
// Songs tab's genre sections, and one song's files and lyrics.
roomRoutes.get("/songs", async (c) =>
  c.json(
    await songs.search(z.string().trim().max(60).catch("").parse(c.req.query("q") ?? ""), c.get("user").id, z.enum(["all", "recent", "favorites"]).catch("all").parse(c.req.query("list")), {
      genre: z.enum(songs.GENRES).optional().catch(undefined).parse(c.req.query("genre")),
      voice: z.enum(songs.VOICES).optional().catch(undefined).parse(c.req.query("voice")),
      offset: z.coerce.number().int().min(0).max(5000).catch(0).parse(c.req.query("offset") ?? 0),
    }),
  ),
);
roomRoutes.get("/songs/browse", async (c) => c.json(await songs.browse()));
// Star a song for your Favorites, or take the star off.
roomRoutes.put("/songs/:songId/favorite", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await songs.setFavorite(c.get("user").id, schemas.uuid.parse(c.req.param("songId")), on));
});
roomRoutes.get("/songs/:songId", async (c) => c.json(await songs.songDetail(schemas.uuid.parse(c.req.param("songId")))));
// The cover studio's private audio session (recording goes through ZEGO, like a room only you are in).
roomRoutes.get("/studio", async (c) => c.json(covers.studioCredentials(c.get("user").id)));
// Open duets to join: ?songId= for one song's.
roomRoutes.get("/duets", async (c) => c.json(await covers.openDuets(z.string().uuid().optional().parse(c.req.query("songId") || undefined), c.get("user").id)));

// A photo in room chat (multipart: "file" JPEG/PNG, "clientMessageId"). Above Lv 10 only.
roomRoutes.post("/rooms/:roomId/chat/image", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  const clientMessageId = z.string().min(1).max(64).parse(form?.get("clientMessageId"));
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  return c.json(await chat.sendChatImage(c.get("user"), roomId(c), clientMessageId, file));
});

// Video mode on / off, the video everyone watches (a YouTube id), and pause/resume/jump. Owner and admins only.
roomRoutes.post("/rooms/:roomId/video", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await video.setMode(c.get("user"), roomId(c), on));
});
const videoPick = z.object({ videoId: z.string().regex(video.VIDEO_ID), duration: z.number().min(0).max(86_400).optional() });
roomRoutes.put("/rooms/:roomId/video", async (c) => {
  const { videoId, duration } = await json(c, videoPick);
  return c.json(await video.play(c.get("user"), roomId(c), videoId, duration));
});
// The queue (up to 5 next videos), loop, and moving on: an admin skips, or any member's player reports the end.
roomRoutes.post("/rooms/:roomId/video/queue", async (c) => {
  const { videoId, duration } = await json(c, videoPick);
  return c.json(await video.enqueue(c.get("user"), roomId(c), videoId, duration));
});
roomRoutes.delete("/rooms/:roomId/video/queue/:index", async (c) =>
  c.json(await video.unqueue(c.get("user"), roomId(c), z.coerce.number().int().min(0).max(video.QUEUE_MAX).parse(c.req.param("index")))),
);
roomRoutes.post("/rooms/:roomId/video/queue/:index/top", async (c) =>
  c.json(await video.promote(c.get("user"), roomId(c), z.coerce.number().int().min(0).max(video.QUEUE_MAX).parse(c.req.param("index")))),
);
roomRoutes.post("/rooms/:roomId/video/loop", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await video.setLoop(c.get("user"), roomId(c), on));
});
roomRoutes.post("/rooms/:roomId/video/next", async (c) => {
  const { videoId } = await json(c, z.object({ videoId: z.string().regex(video.VIDEO_ID) }));
  return c.json(await video.next(c.get("user"), roomId(c), videoId));
});
roomRoutes.post("/rooms/:roomId/video/playback", async (c) => {
  const b = await json(c, z.object({ playing: z.boolean(), position: z.number().min(0).max(86_400).optional() }));
  return c.json(await video.control(c.get("user"), roomId(c), b.playing, b.position));
});

// PK 1v1 between two seated people (owner and admins); DELETE cancels it.
roomRoutes.post("/rooms/:roomId/pk", async (c) => {
  const b = await json(c, z.object({ a: schemas.uuid, b: schemas.uuid, minutes: z.union([z.literal(3), z.literal(5), z.literal(10), z.literal(15)]) })); // rooms.PK_MINUTES
  return c.json(await rooms.startPk(c.get("user"), roomId(c), b.a, b.b, b.minutes));
});
roomRoutes.delete("/rooms/:roomId/pk", async (c) => c.json(await rooms.stopPk(c.get("user"), roomId(c))));

// Top gifters in this room, this week or this month (room members).
roomRoutes.get("/rooms/:roomId/top-gifters", async (c) => {
  const id = roomId(c);
  const { period } = z.object({ period: z.enum(["week", "month"]).default("week") }).parse(c.req.query());
  await rooms.assertMember(id, c.get("user").id);
  return c.json(await maskHidden(await gifts.topGifters(id, period), c.get("user").id));
});

// Rankings sheet (the room's No.X chip): top senders or receivers, today / this week / this month, everywhere or in one
// room (members only). `me`: my own place.
roomRoutes.get("/rankings", async (c) => {
  const q = z.object({ by: z.enum(["senders", "receivers"]), period: z.enum(["day", "week", "month"]).default("week"), roomId: z.string().uuid().optional() }).parse(c.req.query());
  const me = c.get("user").id;
  if (q.roomId) await rooms.assertMember(q.roomId, me);
  const r = await gifts.rankings({ ...q, meId: me });
  return c.json({ rows: await maskHidden(r.rows, me), me: r.me });
});

// Weekly rank among all rooms and the heart level (room members).
roomRoutes.get("/rooms/:roomId/stats", async (c) => {
  const id = roomId(c);
  await rooms.assertMember(id, c.get("user").id);
  return c.json(await rooms.roomStats(id));
});

roomRoutes.post("/rooms/:roomId/zego-token", async (c) => {
  const id = roomId(c);
  await rooms.assertMember(id, c.get("user").id);
  return c.json(await rooms.zegoCredentials(id, c.get("user").id));
});

roomRoutes.post("/rooms/:roomId/seats/:seatIndex/claim", async (c) =>
  c.json(await rooms.claimSeat(c.get("user"), roomId(c), schemas.seatIndex.parse(c.req.param("seatIndex")))),
);
roomRoutes.post("/rooms/:roomId/seats/:seatIndex/release", async (c) =>
  c.json(await rooms.releaseSeat(c.get("user"), roomId(c), schemas.seatIndex.parse(c.req.param("seatIndex")))),
);

const seatIdx = (c: { req: { param: (k: "seatIndex") => string } }) => schemas.seatIndex.parse(c.req.param("seatIndex"));

roomRoutes.post("/rooms/:roomId/seats/:seatIndex/lock", async (c) => {
  const { locked } = await json(c, z.object({ locked: z.boolean() }));
  return c.json(await rooms.setSeatLocked(c.get("user"), roomId(c), seatIdx(c), locked));
});
roomRoutes.post("/rooms/:roomId/seats/:seatIndex/invite", async (c) => {
  const { userId } = await json(c, z.object({ userId: z.uuid() }));
  return c.json(await rooms.inviteToSeat(c.get("user"), roomId(c), seatIdx(c), userId));
});
roomRoutes.post("/rooms/:roomId/seats/:seatIndex/accept-invite", async (c) =>
  c.json(await rooms.claimSeat(c.get("user"), roomId(c), seatIdx(c), { invited: true })),
);
// Live: a viewer asks to co-host (or takes it back); the host and admins see who's asking.
roomRoutes.post("/rooms/:roomId/cohost-request", async (c) => {
  const { on } = await json(c, z.object({ on: z.boolean() }));
  return c.json(await rooms.requestCoHost(c.get("user"), roomId(c), on));
});
roomRoutes.get("/rooms/:roomId/cohost-requests", async (c) => c.json(await rooms.listCoHostRequests(c.get("user"), roomId(c))));
roomRoutes.post("/rooms/:roomId/invite/decline", async (c) => c.json(await rooms.declineInvite(c.get("user"), roomId(c))));

const targetId = (c: { req: { param: (k: "userId") => string } }) => schemas.uuid.parse(c.req.param("userId"));

roomRoutes.post("/rooms/:roomId/admins/:userId", async (c) => c.json(await rooms.setAdmin(c.get("user"), roomId(c), targetId(c), true)));
roomRoutes.delete("/rooms/:roomId/admins/:userId", async (c) => c.json(await rooms.setAdmin(c.get("user"), roomId(c), targetId(c), false)));
roomRoutes.post("/rooms/:roomId/co-owners/:userId", async (c) => c.json(await rooms.setCoOwner(c.get("user"), roomId(c), targetId(c), true)));
roomRoutes.delete("/rooms/:roomId/co-owners/:userId", async (c) => c.json(await rooms.setCoOwner(c.get("user"), roomId(c), targetId(c), false)));
roomRoutes.get("/rooms/:roomId/kicked", async (c) => c.json(await rooms.listKicked(c.get("user"), roomId(c))));
roomRoutes.delete("/rooms/:roomId/kicked/:userId", async (c) => c.json(await rooms.unkick(c.get("user"), roomId(c), targetId(c))));

roomRoutes.post("/rooms/:roomId/participants/:userId/unseat", async (c) => c.json(await rooms.removeFromSeat(c.get("user"), roomId(c), targetId(c))));

// hours: 24, or left out for lifetime (older apps never send it).
roomRoutes.post("/rooms/:roomId/participants/:userId/remove", async (c) => {
  const { hours } = await json(c, z.object({ hours: z.literal(24).optional() }));
  return c.json(await rooms.removeParticipant(c.get("user"), roomId(c), targetId(c), hours));
});
roomRoutes.post("/rooms/:roomId/participants/:userId/mute", async (c) => {
  const { muted } = await json(c, z.object({ muted: z.boolean().default(true) }));
  return c.json(await rooms.setMicMuted(c.get("user"), roomId(c), schemas.uuid.parse(c.req.param("userId")), muted));
});

roomRoutes.post("/rooms/:roomId/participants/:userId/chat-mute", async (c) => {
  const { muted } = await json(c, z.object({ muted: z.boolean().default(true) }));
  return c.json(await rooms.setChatMuted(c.get("user"), roomId(c), schemas.uuid.parse(c.req.param("userId")), muted));
});

roomRoutes.get("/rooms/:roomId/messages", async (c) => {
  const q = query(c, schemas.numericPage);
  return c.json(await chat.history(c.get("user"), roomId(c), q.cursor, q.limit));
});
roomRoutes.post("/rooms/:roomId/messages", async (c) => c.json(await chat.sendChat(c.get("user"), roomId(c), await json(c, schemas.chat)), 201));

roomRoutes.get("/rooms/:roomId/gifts/eligible-recipients", async (c) => c.json(await rooms.eligibleRecipients(c.get("user"), roomId(c))));
roomRoutes.post("/rooms/:roomId/gifts/all-seated", async (c) =>
  c.json(await gifts.sendGiftToAllSeated(c.get("user"), roomId(c), await json(c, schemas.giftAll), c.req.header("Idempotency-Key"))),
);
roomRoutes.post("/rooms/:roomId/gifts", async (c) =>
  c.json(await gifts.sendGift(c.get("user"), roomId(c), await json(c, schemas.gift), c.req.header("Idempotency-Key"))),
);

// Lucky pockets: drop coins for the room to grab (services/luckyPocket.ts).
roomRoutes.get("/rooms/:roomId/pockets", async (c) => c.json(await pockets.openPockets(roomId(c), c.get("user").id)));
roomRoutes.post("/rooms/:roomId/pockets", async (c) =>
  c.json(await pockets.dropPocket(c.get("user"), roomId(c), await json(c, schemas.pocket), c.req.header("Idempotency-Key")), 201),
);
roomRoutes.post("/pockets/:pocketId/grab", async (c) => c.json(await pockets.grabPocket(c.get("user"), c.req.param("pocketId"))));
roomRoutes.get("/pockets/:pocketId", async (c) => c.json(await pockets.pocketResult(c.req.param("pocketId"))));

roomRoutes.get("/gifts", async (c) => c.json(await gifts.listGifts()));
roomRoutes.get("/gifts/bag", async (c) => c.json({ gifts: await gifts.listBag(c.get("user").id) }));
roomRoutes.get("/emotes/rules", async (c) => c.json(await chat.emoteRulesFor(c.get("user"))));
// The flying message switch: what the next one costs me (free ones left today, else the price).
roomRoutes.get("/flying-message", async (c) => c.json(await flying.status(c.get("user"))));
roomRoutes.get("/gift-categories", async (c) => c.json(await gifts.listCategories()));
roomRoutes.get("/wallet", async (c) => {
  const id = c.get("user").id;
  return c.json({ balance: await gifts.getBalance(id), diamonds: (await diamonds.diamondBalance(id)).balance });
});
// Diamonds: total and how much is in agency salary pools, rates (so the app never hardcodes them), recent history.
roomRoutes.get("/wallet/diamonds", async (c) => {
  const id = c.get("user").id;
  return c.json({ ...(await diamonds.diamondBalance(id)), sharePercent: diamonds.DIAMOND_SHARE_PERCENT, diamondsPerCoin: diamonds.DIAMONDS_PER_COIN, history: await diamonds.diamondHistory(id) });
});
// Cash earnings (salaries taken as cash, owner bonuses): balance, bank details, withdrawals.
roomRoutes.get("/cash", async (c) => c.json(await cash.cashOf(c.get("user").id)));
roomRoutes.put("/cash/details", async (c) => {
  const b = await json(
    c,
    z.object({
      accountName: z.string().trim().min(2, "Enter the account holder's name").max(80),
      accountNumber: z.string().trim().regex(/^\d{9,18}$/, "Account number: 9 to 18 digits"),
      ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC looks like SBIN0001234"),
    }),
  );
  return c.json(await cash.setDetails(c.get("user"), b));
});
roomRoutes.post("/cash/withdraw", async (c) => {
  const b = await json(c, z.union([z.object({ usdCents: z.number().int().min(1).max(10_000_000) }), z.object({ rupees: z.number().int().min(1).max(10_000_000) })])); // rupees: app versions before dollars
  return c.json(await cash.requestWithdrawal(c.get("user"), "usdCents" in b ? centsToPaise(b.usdCents) : b.rupees * 100));
});
roomRoutes.post("/wallet/diamonds/convert", async (c) => {
  const b = await json(c, z.object({ diamonds: schemas.coins, idempotencyKey: schemas.idempotencyKey }));
  return c.json(await diamonds.convertToCoins(c.get("user"), b.diamonds, b.idempotencyKey));
});
roomRoutes.get("/wallet/packages", async (c) => c.json(await recharge.packagesFor(c.get("user"))));
roomRoutes.post("/wallet/recharge", async (c) => {
  const { packageId } = await json(c, z.object({ packageId: z.string().min(1).max(64) }));
  return c.json(await recharge.recharge(c.get("user"), packageId, c.req.header("Idempotency-Key")));
});
// Ways to pay in the app besides Google Play (which the app checks itself): UPI and cards, through Cashfree (India only).
roomRoutes.get("/wallet/methods", (c) => {
  const on = cashfree.cashfreeFor(c.get("user"));
  return c.json({ upi: on, card: on });
});
roomRoutes.post("/wallet/recharge/cashfree", async (c) => {
  const b = await json(c, z.object({ packageId: z.string().min(1).max(64), method: z.enum(["upi", "card"]) }));
  return c.json(await cashfree.createOrder(c.get("user"), b.packageId, b.method));
});
// Back from checkout: is my order paid? Credits it if so (once).
roomRoutes.post("/wallet/recharge/cashfree/:orderId/check", async (c) => c.json(await cashfree.settleOrder(c.req.param("orderId"), c.get("user").id)));
roomRoutes.post("/wallet/recharge/google", async (c) => {
  const b = await json(c, z.object({ productId: z.string().min(1).max(64), purchaseToken: z.string().min(1).max(4096) }));
  return c.json(await recharge.rechargeGoogle(c.get("user"), b.productId, b.purchaseToken));
});
roomRoutes.get("/wallet/transactions", async (c) => {
  const q = query(c, schemas.numericPage);
  return c.json(await gifts.ledger(c.get("user").id, q.cursor, q.limit));
});

// ---------- live streams ----------
roomRoutes.get("/lives", async (c) => {
  const q = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(c.req.query());
  return c.json(await live.listLives(q.cursor, q.limit, countryOf(c)));
});
roomRoutes.get("/me/live", async (c) => c.json({ room: await rooms.getMyRoom(c.get("user"), "LIVE") }));
// The go-live screen's camera preview starts the ZEGO engine before any room exists (the app id is public); `last`:
// the cover and title of your last live, filled in so they aren't entered again every time.
roomRoutes.get("/lives/preview", async (c) => c.json({ appId: config.zegoAppId, last: await live.lastLive(c.get("user").id) }));
roomRoutes.post("/lives", async (c) => {
  const { title, ...opts } = await json(
    c,
    z.object({ title: z.string().trim().min(1).max(60), sameCover: z.boolean().optional(), password: z.string().regex(/^\d{4}$/, "The code must be 4 digits").optional(), cameraOff: z.boolean().optional(), noScreenshots: z.boolean().optional() }),
  );
  await assertClean(c.get("user"), "ROOM", title);
  return c.json(await live.startLive(c.get("user"), title, opts), 201);
});
roomRoutes.post("/lives/:roomId/end", async (c) => c.json(await live.endLive(c.get("user"), roomId(c))));

// Live PK: the running battle for a live room; invite another live host; the invited host accepts or declines; either ends it.
roomRoutes.get("/lives/:roomId/pk", async (c) => {
  const id = roomId(c);
  await rooms.assertMember(id, c.get("user").id);
  return c.json({ pk: await live.livePkFor(id) });
});
roomRoutes.post("/lives/:roomId/pk", async (c) => {
  const b = await json(c, z.object({ targetRoomId: schemas.uuid, minutes: z.union([z.literal(3), z.literal(5), z.literal(10)]) })); // live.LIVE_PK_MINUTES
  return c.json(await live.invitePk(c.get("user"), roomId(c), b.targetRoomId, b.minutes));
});
const pkId = (c: { req: { param: (k: "pkId") => string } }) => schemas.uuid.parse(c.req.param("pkId"));
roomRoutes.get("/live-pks/:pkId/gifters", async (c) => c.json(await live.pkGifters(pkId(c), schemas.uuid.parse(c.req.query("roomId")))));
roomRoutes.post("/live-pks/:pkId/accept", async (c) => c.json(await live.acceptPk(c.get("user"), pkId(c))));
roomRoutes.post("/live-pks/:pkId/decline", async (c) => c.json(await live.declinePk(c.get("user"), pkId(c))));
roomRoutes.delete("/live-pks/:pkId", async (c) => c.json(await live.cancelPk(c.get("user"), pkId(c))));
// Live streams: your seat's camera off (audio only) / on.
roomRoutes.post("/rooms/:roomId/camera", async (c) => {
  const { off } = await json(c, z.object({ off: z.boolean() }));
  return c.json(await rooms.setCameraOff(c.get("user"), roomId(c), off));
});
// Staff: pin a room to the top of the list (up to 4, the official room included) or unpin it.
roomRoutes.post("/rooms/:roomId/pin", async (c) => {
  const { pinned } = await json(c, z.object({ pinned: z.boolean() }));
  return c.json(await rooms.setPinned(c.get("user"), roomId(c), pinned));
});
