import { sql } from "drizzle-orm";
import type { LudoState } from "../lib/ludo";
import type { PoolState } from "../lib/pool";
import type { DrawState } from "../lib/draw";
import type { MafiaState } from "../lib/mafia";
import type { KaraokeState } from "../lib/karaoke";
import type { ChessState } from "../lib/chess";
import type { WheelState } from "../lib/wheel";
import type { CarromState } from "../lib/carrom";
import type { NoticePage } from "../lib/noticePages";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSequence,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts("created_at").notNull().defaultNow();

// User public ids: 630000001, 630000002, ... in signup order (never reused, never start with 0).
export const userPublicIdSeq = pgSequence("user_public_id_seq", { startWith: 630000001 });

export const userStatus = pgEnum("user_status", ["ACTIVE", "SUSPENDED", "BANNED"]);
export const gender = pgEnum("gender", ["MALE", "FEMALE", "OTHER"]);
export const roomStatus = pgEnum("room_status", ["CREATED", "LIVE", "ENDING", "ENDED", "FAILED"]);
export const roomPrivacy = pgEnum("room_privacy", ["PUBLIC", "LOCKED", "PRIVATE"]);
export const roomKind = pgEnum("room_kind", ["AUDIO", "LIVE"]);
export const livePkStatus = pgEnum("live_pk_status", ["INVITED", "ACTIVE", "ENDED", "DECLINED", "CANCELLED"]);
export const participantRole = pgEnum("participant_role", ["HOST", "MODERATOR", "SPEAKER", "AUDIENCE"]);
export const presenceStatus = pgEnum("presence_status", ["CONNECTED", "DISCONNECTED", "LEFT", "REMOVED"]);
export const messageType = pgEnum("message_type", ["USER", "SYSTEM"]);

export const cosmeticKind = pgEnum("cosmetic_kind", ["AVATAR_FRAME", "CARD_DECOR", "CHAT_BUBBLE", "ENTRY_EFFECT", "SEAT_SKIN", "ROOM_BACKGROUND"]);

// Profile decorations. The artwork is SVG markup stored here, so new items need no app release.
export const cosmetics = pgTable("cosmetics", {
  id: text("id").primaryKey(),
  kind: cosmeticKind("kind").notNull(),
  name: text("name").notNull(),
  svg: text("svg").notNull(),
  // Animated version (an .svga path under public/, e.g. games/fx/svip/frame/1.svga): the app plays it in place of the svg.
  svga: text("svga"),
  // Chat bubbles: { gradient: [from, to], border, text }. The svg is the corner ornament.
  // Profile cards: { edge }: where the card's top edge crosses the art, % from its top.
  // Seat skins: { locked }: the locked seat's art (games/items/<file>: an SVGA or a picture), if it has its own.
  style: jsonb("style").$type<{ gradient: string[]; border: string; text: string } | { edge: number } | { locked: string }>(),
  enabled: boolean("enabled").notNull().default(true),
  // SVIP tier needed to equip and show it (0 = anyone). A lapsed tier hides the item until earned again.
  minSvip: integer("min_svip").notNull().default(0),
  // Room backgrounds: the room owner's level needed to use it (0 = any level).
  minLevel: integer("min_level").notNull().default(0),
  // Room backgrounds: the one every room shows until its owner picks another (one at a time; usable by everyone).
  isDefault: boolean("is_default").notNull().default(false),
  // Items made in the admin panel (Items): only people who own one (user_cosmetics, until it expires) can wear it.
  exclusive: boolean("exclusive").notNull().default(false),
  forPrize: boolean("for_prize").notNull().default(false), // offered as an event prize
  forMall: boolean("for_mall").notNull().default(false), // sold in the Mall (needs a mallPrice too)
  mallPrice: integer("mall_price"), // coins; null = not for sale yet
  mallDays: integer("mall_days"), // how long a purchase lasts; null = forever. Buying again adds the days on.
  // Internal only (e.g. staff frames): never an event prize or in the Mall; only given by staff (Give to user, Roles).
  internal: boolean("internal").notNull().default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
});

// Video mode playback. Now = position + (playing ? seconds since `at` : 0). videoId null = mode on, nothing picked yet.
// duration: seconds, as the picking admin's phone measured it (0/absent = unknown). queue: up to 5 videos to play next.
// loop: when the video ends with nothing queued, start it again (else it stops).
export type VideoItem = { videoId: string; title: string; duration?: number; by?: string }; // by: who queued it (dropped when they leave)
export type VideoState = { videoId: string | null; title: string | null; duration?: number; position: number; playing: boolean; at: string; by?: string; queue?: VideoItem[]; loop?: boolean }; // by: who played it (it stops when they leave)

// The Recharge Notification account: the app's system sender (coin receipts). Its phone fails E.164, so nobody can sign
// in as it. It can't be visited, followed or found, and the app shows it with a verified tick.
export const SYSTEM_PHONE = "+0000000000";

// Special ID badge designs (public/games/fx/special-id/<name>.svga, drawn by the app with the ID in its slot). Every ID
// starts as violet; the admin panel can set another when giving it, and the owner changes it in Style.
export const SPECIAL_ID_STYLES = ["fire", "ice", "violet"] as const;
export type SpecialIdStyle = (typeof SPECIAL_ID_STYLES)[number];

// Countries (admin panel > Countries, services/countries.ts): the app's list, and each one's own user ID range.
export const countries = pgTable(
  "countries",
  {
    code: text("code").primaryKey(), // ISO, two capitals: "PK" (the app draws the flag from it)
    name: text("name").notNull(),
    idPrefix: integer("id_prefix").notNull().unique(), // the first two digits of its users' 9-digit IDs; fixed
    lastId: bigint("last_id", { mode: "number" }), // the last ID given out; null for India, which uses user_public_id_seq
    enabled: boolean("enabled").notNull().default(true), // off: not offered in the app
    createdAt: createdAt(),
  },
  (t) => [check("countries_code", sql`${t.code} ~ '^[A-Z]{2}$'`), check("countries_id_prefix", sql`${t.idPrefix} between 10 and 99`)],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // A user signs in with a phone, a Google account, or both.
    phone: text("phone").unique(),
    googleSub: text("google_sub").unique(),
    email: text("email"), // the linked Google account's email, refreshed at each Google sign-in (staff see it in the panel)
    displayName: text("display_name"),
    avatarUrl: text("avatar_url"),
    bio: text("bio"),
    status: userStatus("status").notNull().default("ACTIVE"),
    // Recharge points (1 per coin recharged, app or coin seller) plus claimed task XP (lib/tasks.ts); the level comes from
    // level_thresholds. Never decreases. bigint: a lifetime total of coins can pass what a 32-bit column holds.
    xp: bigint("xp", { mode: "number" }).notNull().default(0),
    // Equipped decorations (null = none).
    avatarFrameId: text("avatar_frame_id").references(() => cosmetics.id),
    cardDecorId: text("card_decor_id").references(() => cosmetics.id),
    chatBubbleId: text("chat_bubble_id").references(() => cosmetics.id),
    entryEffectId: text("entry_effect_id").references(() => cosmetics.id), // an owned entry effect, played on entering rooms
    seatSkinId: text("seat_skin_id").references(() => cosmetics.id), // an owned seat skin: every seat in the rooms they own wears it
    // Chosen once when setting up the profile (staff can change it); null = not chosen yet, counts as India.
    country: text("country").references(() => countries.code),
    // Public 9-digit number shown on the profile, in signup order from 630000001 (migration 0079); other countries have
    // their own first two digits (services/countries.ts).
    publicId: bigint("public_id", { mode: "number" }).notNull().unique().default(sql`nextval('user_public_id_seq')`),
    // Premium short ID: capital letters/digits (stored uppercase), granted by staff. New ones are 4-6 characters (older 3-9 ones stay), so they never clash with a 9-digit public id.
    specialId: text("special_id").unique(),
    specialIdStyle: text("special_id_style").$type<SpecialIdStyle>().notNull().default("violet"), // its badge design: set in the admin panel, changed by the owner in Style
    salaryInCoins: boolean("salary_in_coins").notNull().default(false), // agency host: take the monthly salary as coins (+10%) instead of cash
    specialIdExpiresAt: ts("special_id_expires_at"), // a Special ID won for N days; null = keeps it
    // Style choices: hide my Special ID from others (it still finds me in search), and my SVIP seat medal on or off.
    hideSpecialId: boolean("hide_special_id").notNull().default(false),
    showSeatMedal: boolean("show_seat_medal").notNull().default(true),
    showEntrance: boolean("show_entrance").notNull().default(true), // off: no entry effect or SVIP entrance plays when they join a room
    showFullEntrance: boolean("show_full_entrance").notNull().default(true), // SVIP: the tier's full-screen entrance plays when they enter (Style > Entry effects)
    entryTier: integer("entry_tier"), // SVIP: which tier's entry banner they wear (any up to their own); null = their own tier
    seatMedalTier: integer("seat_medal_tier"), // SVIP: which tier's seat medal they wear (any up to their own); null = their own
    fullEntryTier: integer("full_entry_tier"), // SVIP: which tier's full-screen entrance they wear (any up to their own); null = their own
    // Privacy (Settings > Privacy): let others open my followers/following/friends lists; let others see my online and
    // last-seen status.
    showFollows: boolean("show_follows").notNull().default(true),
    showLastSeen: boolean("show_last_seen").notNull().default(true),
    noScreenshots: boolean("no_screenshots").notNull().default(false), // others can't screenshot my profile or save my pictures (the app blocks it)
    dmFriendsOnly: boolean("dm_friends_only").notNull().default(false), // SVIP4: only mutual follows may message me (off: anyone can)
    hideRank: boolean("hide_rank").notNull().default(false), // SVIP: no name or picture on leaderboards
    hideIdentity: boolean("hide_identity").notNull().default(false), // SVIP6: shown to others as "Mystery User" (lib/mystery.ts)
    songUploader: boolean("song_uploader").notNull().default(false), // may add karaoke songs on the website's Add songs page (no staff role needed)
    // Staff role (null = regular user): a staff_roles id. "OWNER" is the owner's fixed role; the others are made in the
    // admin panel > Roles. Drives what they can do (services/roles.ts) and how they look (tick, badge, frame).
    staffRole: text("staff_role").references((): AnyPgColumn => staffRoles.id),
    // V tags (admin panel > V tags) given by staff, in the types' order: the first is the one shown on pictures and names.
    vTags: text("v_tags").array().notNull().default(sql`'{}'::text[]`),
    noticesSeenAt: ts("notices_seen_at"), // inbox Notices tile: notices after this are unread
    // About me (all optional). Age and zodiac are worked out from the birthday in the app.
    gender: gender("gender"),
    birthday: date("birthday", { mode: "string" }),
    hometown: text("hometown"),
    interests: text("interests").array().notNull().default(sql`'{}'`), // tags from lib/profileOptions INTERESTS
    // Badges shown on the badge wall at the top of the profile, in order (max 9; only ones still owned show).
    pinnedBadges: text("pinned_badges").array().notNull().default(sql`'{}'`),
    hiddenMedals: text("hidden_medals").array().notNull().default(sql`'{}'`), // medals they took off (Style): not on their profile or in room chat
    // Profile cover photos (uploads), shown as a slideshow; first is the main one. Max 6 (lib/profileOptions).
    coverUrls: text("cover_urls").array().notNull().default(sql`'{}'`),
    bannedUntil: ts("banned_until"), // status BANNED: when it lifts by itself (null = lifetime)
    banReason: text("ban_reason"), // shown to them when they try to sign in
    // The phone they last used (Android ID, sent by the app on every request): a referral from the inviter's own phone doesn't count.
    deviceId: text("device_id"),
    // My referral code: 6 random characters, made the first time I open Invite friends; never changes (services/referrals.ts).
    inviteCode: text("invite_code").unique(),
    lastSeenAt: ts("last_seen_at"), // when their app last connected or went away ("Last seen …"); online is live (isOnline)
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_display_name_lower").on(sql`lower(${t.displayName})`),
    check("special_id_format", sql`${t.specialId} ~ '^[A-Z0-9]{3,9}$'`),
    // Only one app owner (the gold tick).
    uniqueIndex("users_single_owner").on(t.staffRole).where(sql`${t.staffRole} = 'OWNER'`),
  ],
);

export const userSessions = pgTable("user_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id),
  refreshTokenHash: text("refresh_token_hash").notNull().unique(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
  // "app": a phone. One per account: signing in on another phone ends it (replacedAt set). "web": the website.
  client: text("client").notNull().default("app"),
  replacedAt: ts("replaced_at"),
  // One-tap sign-in after a logout (services/auth.ts quickSignIn): the hash of the token the phone keeps. Single use.
  quickTokenHash: text("quick_token_hash").unique(),
  createdAt: createdAt(),
});

export const otpCodes = pgTable("otp_codes", {
  phone: text("phone").primaryKey(),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: ts("expires_at").notNull(),
});

// Room numbers people can read out and search for: 100001, 100002, ... (never reused).
export const roomNumberSeq = pgSequence("room_number_seq", { startWith: 100001 });

export const rooms = pgTable(
  "rooms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    number: integer("number").notNull().unique().default(sql`nextval('room_number_seq')`),
    zegoRoomId: text("zego_room_id").notNull().unique(),
    hostUserId: uuid("host_user_id").notNull().references(() => users.id),
    country: text("country").notNull().default("IN").references(() => countries.code), // its owner's: which country's list and pins it's in
    title: text("title").notNull(),
    category: text("category"),
    coverUrl: text("cover_url"),
    status: roomStatus("status").notNull().default("CREATED"),
    seatCount: integer("seat_count").notNull(),
    version: integer("version").notNull().default(0),
    listenerCount: integer("listener_count").notNull().default(0),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    endedAt: ts("ended_at"),
    // Room level points given by an admin (official rooms), added to the earned ones; set by SQL.
    bonusPoints: bigint("bonus_points", { mode: "number" }).notNull().default(0),
    // Charisma counter: while set, each person's charisma = coins of gifts they received in this room since then. null = off.
    charismaStartedAt: ts("charisma_started_at"),
    // Running PK 1v1 battle between two seated people (null = none). Scores = gift coins each receives in this room in [startedAt, endsAt).
    pk: jsonb("pk").$type<{ a: string; b: string; startedAt: string; endsAt: string }>(),
    // Ludo mode (null = off): the lobby or running game, see lib/ludo.ts. Seats show in one row with the board below.
    ludo: jsonb("ludo").$type<LudoState>(),
    // 8 Ball Pool mode (null = off): the lobby or running game, see lib/pool.ts. Seats in one row, the table below.
    pool: jsonb("pool").$type<PoolState>(),
    // Draw & Guess mode (null = off): the lobby or running game, see lib/draw.ts. Seats in one row, the canvas below.
    draw: jsonb("draw").$type<DrawState>(),
    // Mafia mode (null = off): the lobby or running game, see lib/mafia.ts. Seats in one row, the board below.
    mafia: jsonb("mafia").$type<MafiaState>(),
    // Karaoke mode (null = off): the song queue and who is singing, see lib/karaoke.ts. Seats in one row, lyrics below.
    karaoke: jsonb("karaoke").$type<KaraokeState>(),
    // Chess mode (null = off): the lobby or running game, see lib/chess.ts. Seats in one row, the board below.
    chess: jsonb("chess").$type<ChessState>(),
    // Horn Clash mode: seats in one row, the field below. Matches live in memory (services/hornClash.ts).
    horn: boolean("horn").notNull().default(false),
    // Voya Racers mode: seats in one row, the race below. Races live in memory (services/race.ts).
    race: boolean("race").notNull().default(false),
    // Wheel mode (null = off): the elimination wheel round people pay into, see lib/wheel.ts and services/wheel.ts.
    wheel: jsonb("wheel").$type<WheelState>(),
    // Carrom mode (null = off): the lobby or running game, see lib/carrom.ts. Seats in one row, the board below.
    carrom: jsonb("carrom").$type<CarromState>(),
    // Video mode (null = off): the shared YouTube player under the seat row, see services/video.ts.
    video: jsonb("video").$type<VideoState>(),
    // PUBLIC: listed, anyone joins. LOCKED: listed with a lock; joining needs the 4-digit password (hashed here).
    // PRIVATE: hidden from lists and profiles; only the owner and room admins can enter.
    privacy: roomPrivacy("privacy").notNull().default("PUBLIC"),
    passwordHash: text("password_hash"),
    // Room settings (owner/admins): backdrop preset, "X joined" notices, full-screen gift effects + banners.
    background: text("background").notNull().default("night"),
    backgroundUrl: text("background_url"), // a custom photo backdrop (wins over the preset); null = use the preset
    // A background picture from the admin panel (Items > Room backgrounds), if one is chosen (wins over the preset).
    backgroundItemId: text("background_item_id").references(() => cosmetics.id),
    showEntry: boolean("show_entry").notNull().default(true),
    giftAnimations: boolean("gift_animations").notNull().default(true),
    notice: text("notice").notNull().default(""), // written by the owner/admins, read by everyone in the room; "" = none
    noScreenshots: boolean("no_screenshots").notNull().default(false), // everyone in the room: screenshots and recordings blocked (Android)
    adminsEditProfile: boolean("admins_edit_profile").notNull().default(true), // owner's choice: may admins change the room name and image
    adminsLock: boolean("admins_lock").notNull().default(false), // owner's choice: may admins lock the room or make it private (else owner only)
    chatMuted: boolean("chat_muted").notNull().default(false), // owner/admins: only they may write in room chat while on
    // AUDIO: the permanent party room. LIVE: a video live stream (seat 0 = host camera, 1-3 = co-hosts), ended when the host stops.
    kind: roomKind("kind").notNull().default("AUDIO"),
    // Pinned to the top of its country's room list, in slot order (1-4; each country has its own four). Slot 1 is the official help room (`official`),
    // set by src/db/officialRoom.ts; staff pin others. Everything else is ranked below them (services/rooms listRooms).
    pinSlot: integer("pin_slot"),
    official: boolean("official").notNull().default(false),
  },
  (t) => [
    check("rooms_seat_count", sql`${t.seatCount} in (4, 8, 10, 12, 16, 20)`),
    check("rooms_pin_slot", sql`${t.pinSlot} between 1 and 4`),
    uniqueIndex("rooms_pin_slot_unique").on(t.country, t.pinSlot).where(sql`${t.pinSlot} is not null`),
    // One open room of each kind per host (an audio room and a live stream can run side by side).
    uniqueIndex("rooms_one_open_per_host_kind").on(t.hostUserId, t.kind).where(sql`${t.status} in ('CREATED', 'LIVE')`),
    index("rooms_status_started").on(t.status, t.startedAt),
  ],
);

export const roomParticipants = pgTable(
  "room_participants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    role: participantRole("role").notNull().default("AUDIENCE"),
    presence: presenceStatus("presence").notNull().default("CONNECTED"),
    joinedAt: createdAt(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    leftAt: ts("left_at"),
  },
  (t) => [
    uniqueIndex("room_participants_active").on(t.roomId, t.userId).where(sql`${t.leftAt} is null`),
    index("room_participants_user").on(t.userId),
    index("room_participants_room").on(t.roomId), // room level: everyone's time in a room
  ],
);

export const roomSeats = pgTable(
  "room_seats",
  {
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    seatIndex: integer("seat_index").notNull(),
    rowIndex: integer("row_index").notNull(),
    columnIndex: integer("column_index").notNull(),
    occupantUserId: uuid("occupant_user_id").references(() => users.id),
    streamId: text("stream_id"),
    micMuted: boolean("mic_muted").notNull().default(false),
    // Muted by the owner/an admin: the occupant can't unmute themselves until a moderator does or they leave the stage.
    modMuted: boolean("mod_muted").notNull().default(false),
    // Live streams: this seat's camera is off (audio-only co-host, or camera switched off); viewers see the avatar.
    cameraOff: boolean("camera_off").notNull().default(false),
    locked: boolean("locked").notNull().default(false),
    assignedAt: ts("assigned_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.roomId, t.seatIndex] }),
    // A user can hold at most one seat per room.
    uniqueIndex("room_seats_one_per_user").on(t.roomId, t.occupantUserId).where(sql`${t.occupantUserId} is not null`),
  ],
);

// Per-room roles and bans live outside room_participants so they survive leave/rejoin.
export const roomAdmins = pgTable(
  "room_admins",
  {
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    grantedBy: uuid("granted_by").notNull().references(() => users.id),
    coOwner: boolean("co_owner").notNull().default(false), // a co-owner: the owner's powers except co-owners and earnings
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] })],
);

export const roomKicks = pgTable(
  "room_kicks",
  {
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    kickedBy: uuid("kicked_by").notNull().references(() => users.id),
    createdAt: createdAt(),
    expiresAt: ts("expires_at"), // they may come back after this; null = until someone allows them back
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] })],
);

// People the owner/an admin stopped from writing in this room's chat (spam, abuse). Survives leave/rejoin.
export const roomChatMutes = pgTable(
  "room_chat_mutes",
  {
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    mutedBy: uuid("muted_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] })],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    senderUserId: uuid("sender_user_id").references(() => users.id),
    body: text("body").notNull(),
    mentions: jsonb("mentions").$type<string[]>().notNull().default([]),
    type: messageType("type").notNull().default("USER"),
    payload: jsonb("payload"),
    moderationStatus: text("moderation_status").notNull().default("VISIBLE"),
    clientMessageId: text("client_message_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("chat_messages_room").on(t.roomId, t.id),
    uniqueIndex("chat_messages_client_id").on(t.roomId, t.senderUserId, t.clientMessageId),
  ],
);

// 1:1 messages between friends (mutual follows).
// Coin receipt shown in the inbox. txnId is the wallet ledger entry ("TXN<id>"), so support can find it.
export type CoinNotice = {
  kind: "RECHARGE" | "SELLER";
  status: "SUCCESS" | "PENDING" | "FAILED";
  coins: number;
  balance: number | null; // wallet after it, when it succeeded
  txnId: string;
  paidRupees?: number; // in-app purchases only
  bonus?: number; // first recharge offer: extra coins on top of `coins`
};

export const directMessages = pgTable(
  "direct_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    recipientId: uuid("recipient_id").notNull().references(() => users.id),
    body: text("body").notNull(),
    clientMessageId: text("client_message_id"),
    cpProposalId: uuid("cp_proposal_id").references(() => cpProposals.id), // set when the message is a CP proposal card
    imageUrl: text("image_url"), // a photo message (body is "📷 Photo", so inbox previews and older apps still read)
    audioUrl: text("audio_url"), // a voice message (body is "🎤 Voice message"), with its length
    audioMs: integer("audio_ms"),
    roomId: uuid("room_id").references(() => rooms.id), // a room invite sent while you were offline: shows a Join button
    familyId: uuid("family_id").references(() => families.id, { onDelete: "set null" }), // a family invite: shows a View family button
    agencyId: uuid("agency_id").references(() => agencies.id), // an agency invite: shows a View invite button
    notice: jsonb("notice").$type<CoinNotice>(), // a coin receipt from the Recharge Notification account: shows as a card
    // An animated emote (body is its text, for previews and older apps); `reply`: the message this one answers (a
    // snippet, since chats live on phones); `forwarded`: passed on from another chat.
    payload: jsonb("payload").$type<{ roleOffer?: true; emote?: string; result?: string; reply?: { id: number; senderId: string; body: string }; forwarded?: true }>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("direct_messages_pair").on(t.senderId, t.recipientId, t.id),
    index("direct_messages_inbox").on(t.recipientId, t.id), // unread counts
    uniqueIndex("direct_messages_client_id").on(t.senderId, t.clientMessageId),
  ],
);

// "Delete for everyone" notes waiting for a phone: `peerId` deleted their message `messageId` in the chat with `userId`.
// The phone removes it (only if `peerId` really sent it) and acks; then the note goes. Kept 30 days like messages.
export const dmUnsends = pgTable(
  "dm_unsends",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    peerId: uuid("peer_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    body: text("body"), // set: an edit (the message's new text), not a delete
    createdAt: createdAt(),
  },
  (t) => [index("dm_unsends_user").on(t.userId, t.id)],
);

// Gift box tabs, managed in the admin panel: shown in sortOrder; a hidden category hides its gifts from the box.
export const giftCategories = pgTable("gift_categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: createdAt(),
});

export const giftCatalog = pgTable(
  "gift_catalog",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    assetUrl: text("asset_url").notNull(),
    coinPrice: integer("coin_price").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    maxQuantity: integer("max_quantity").notNull().default(99),
    sortOrder: integer("sort_order").notNull().default(0),
    svg: text("svg"), // optional artwork (SVG markup); emoji fallback in the app when null
    animation: text("animation"), // motion preset the app plays when sent, e.g. "launch"; "pop" if null + svg
    effect: text("effect"), // SVGA (path under /games/fx) played full screen once when sent; replaces the svg motion
    lucky: boolean("lucky").notNull().default(false), // a lucky gift: the sender may win coins back; nothing counts for the receiver
    muted: boolean("muted").notNull().default(false), // its effect plays without the sound inside the file
    lightup: boolean("lightup").notNull().default(false), // a light-up gift: its last sender shows on the recipient's light-up wall
    minLevel: integer("min_level").notNull().default(0), // 0: anyone can send it; else shown to all, sendable from this user level
    categoryId: integer("category_id").notNull().default(1).references(() => giftCategories.id), // 1 = Classic
    createdAt: createdAt(),
  },
  (t) => [check("gift_price_positive", sql`${t.coinPrice} > 0`)],
);

// Light-up: for each gift a person has received, the last person who sent it to them (a new sender takes it over).
// Shown on their profile's light-up wall; the room hears when someone lights one up or takes one over.
export const giftLightups = pgTable(
  "gift_lightups",
  {
    recipientId: uuid("recipient_id").notNull().references(() => users.id),
    giftId: text("gift_id").notNull().references(() => giftCatalog.id),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    litAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.recipientId, t.giftId] })],
);

export const walletAccounts = pgTable(
  "wallet_accounts",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
    version: integer("version").notNull().default(0),
    // Sum of this wallet's ledger rows, kept by the database (migration 0083). A transaction can only commit when
    // balance = ledgerTotal, so no coin moves without a ledger row. Never set it from code.
    ledgerTotal: bigint("ledger_total", { mode: "number" }).notNull().default(0),
  },
  (t) => [check("wallet_non_negative", sql`${t.balance} >= 0`)],
);

// Append-only: code never updates or deletes rows; corrections are compensating entries.
export const walletLedger = pgTable(
  "wallet_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    entryType: text("entry_type").notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    referenceType: text("reference_type").notNull(),
    referenceId: text("reference_id").notNull(),
    // The wallet's balance right after this row, set by the database. Rows can't be changed or deleted (migration 0083):
    // a mistake is fixed with a correcting row.
    balanceAfter: bigint("balance_after", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [index("wallet_ledger_user").on(t.userId, t.id), index("wallet_ledger_type_time").on(t.entryType, t.createdAt), index("wallet_ledger_time").on(t.createdAt)],
);

// Diamonds: what gift recipients earn (a share of the coins spent). Convertible to coins; agency hosts can also withdraw.
export const diamondAccounts = pgTable(
  "diamond_accounts",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
  },
  (t) => [check("diamonds_non_negative", sql`${t.balance} >= 0`)],
);

// Append-only, like walletLedger. idempotencyKey is set for user-initiated moves (conversions), so a retry can't repeat one.
export const diamondLedger = pgTable(
  "diamond_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    entryType: text("entry_type").notNull(), // GIFT_RECEIVED | CONVERT_TO_COINS
    amount: bigint("amount", { mode: "number" }).notNull(),
    referenceType: text("reference_type").notNull(),
    referenceId: text("reference_id").notNull(),
    idempotencyKey: text("idempotency_key"),
    createdAt: createdAt(),
  },
  (t) => [index("diamond_ledger_user").on(t.userId, t.id), uniqueIndex("diamond_ledger_idempotency").on(t.userId, t.idempotencyKey)],
);

export const giftTransactions = pgTable(
  "gift_transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    recipientId: uuid("recipient_id").notNull().references(() => users.id),
    giftId: text("gift_id").notNull().references(() => giftCatalog.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    recipientSeatIndex: integer("recipient_seat_index").notNull(),
    quantity: integer("quantity").notNull(),
    coinsDebited: integer("coins_debited").notNull(), // the gifts' coin value (for Bag gifts too, though no coins moved)
    fromBag: boolean("from_bag").notNull().default(false), // sent free from the sender's Bag (gift_bag), not paid for
    status: text("status").notNull().default("SETTLED"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
  },
  // Self-gifting is allowed, so there's no sender <> recipient check.
  (t) => [
    uniqueIndex("gift_tx_idempotency").on(t.senderId, t.idempotencyKey),
    index("gift_tx_room_time").on(t.roomId, t.createdAt), // room charisma sums
    index("gift_tx_recipient_time").on(t.recipientId, t.createdAt), // weekly charisma on profiles
    index("gift_tx_sender_time").on(t.senderId, t.createdAt), // monthly family contribution
    index("gift_tx_pair").on(t.recipientId, t.senderId), // what each CP partner gave, to order relationships
  ],
);

// Gifts in someone's Bag (event prizes, event tasks, staff grants): sent free from the gift box, each counting at its
// full value for the receiver, rankings, events, PK and the room owner's reward.
export const giftBag = pgTable(
  "gift_bag",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    giftId: text("gift_id").notNull().references(() => giftCatalog.id),
    count: integer("count").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.giftId] }), check("gift_bag_count", sql`${t.count} >= 0`)],
);

export const follows = pgTable(
  "follows",
  {
    followerId: uuid("follower_id").notNull().references(() => users.id),
    followedId: uuid("followed_id").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.followerId, t.followedId] }), index("follows_followed").on(t.followedId), check("follow_no_self", sql`${t.followerId} <> ${t.followedId}`)],
);

export const blocks = pgTable(
  "blocks",
  {
    blockerId: uuid("blocker_id").notNull().references(() => users.id),
    blockedId: uuid("blocked_id").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.blockerId, t.blockedId] }), check("block_no_self", sql`${t.blockerId} <> ${t.blockedId}`)],
);

export const reports = pgTable("reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  reporterId: uuid("reporter_id").notNull().references(() => users.id),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  reason: text("reason").notNull(),
  details: text("details"),
  evidence: jsonb("evidence"), // reported inbox messages (copied from the reporter's phone); the only chats kept
  status: text("status").notNull().default("OPEN"),
  resolvedBy: uuid("resolved_by"),
  resolution: text("resolution"),
  createdAt: createdAt(),
});

export type User = typeof users.$inferSelect;

// Coin purchases. provider: "DEV" test (no money), "SELLER", "GOOGLE", "GOOGLE_TEST" (Play license tester, no money),
// "CASHFREE" (UPI or card, through Cashfree; orderId = Cashfree's cf_order_id).
export const recharges = pgTable(
  "recharges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    packageId: text("package_id").notNull(),
    coins: integer("coins").notNull(),
    pricePaise: integer("price_paise").notNull(),
    provider: text("provider").notNull(),
    orderId: text("order_id"), // Google Play order number (GPA.…), to match Play Console orders and refunds; null otherwise
    status: text("status").notNull().default("SUCCESS"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("recharges_idempotency").on(t.userId, t.idempotencyKey),
    // A Google Play token credits once, whichever account sends it.
    uniqueIndex("recharges_google_token").on(t.idempotencyKey).where(sql`${t.provider} in ('GOOGLE', 'GOOGLE_TEST')`),
    check("recharge_coins_positive", sql`${t.coins} > 0`),
  ],
);

// Total recharge XP (1 per coin recharged) needed to reach each level. Edit rows to retune; the server reloads every minute.
export const levelThresholds = pgTable(
  "level_thresholds",
  {
    level: integer("level").primaryKey(),
    xpRequired: bigint("xp_required", { mode: "number" }).notNull(), // bigint: the top levels pass 2^31 coins
  },
  (t) => [check("level_positive", sql`${t.level} >= 1`), check("xp_required_non_negative", sql`${t.xpRequired} >= 0`)],
);

// Level badge art (admin panel > Level badges): a row is used from its level up to the next row's level. No row covers
// a level: the app draws its plain "Lv N" pill. w/h: the art's own shape, so the app keeps it.
export const levelBadges = pgTable(
  "level_badges",
  {
    level: integer("level").primaryKey(),
    art: text("art").notNull(), // games/items/<file>: an SVGA or a picture
    w: integer("w").notNull(),
    h: integer("h").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [check("level_badge_level", sql`${t.level} between 0 and 1000`)],
);

// Profile badges. Artwork is SVG markup in the DB, so new badges need no app release.
export const badges = pgTable("badges", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  svg: text("svg").notNull(),
  svga: text("svga"), // animated version (games/items/<file>.svga), played instead of the svg
  kind: text("kind").$type<"BADGE" | "MEDAL">().notNull().default("BADGE"), // medals: their own tab and profile section
  forPrize: boolean("for_prize").notNull().default(false), // offered as an event prize (admin panel > Items)
  forMall: boolean("for_mall").notNull().default(false),
  internal: boolean("internal").notNull().default(false), // never a prize or in the Mall; only given by staff
  enabled: boolean("enabled").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
});

// Badges a user holds. expiresAt null = never expires; expired rows are simply not shown.
export const userBadges = pgTable(
  "user_badges",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    badgeId: text("badge_id").notNull().references(() => badges.id),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    expiresAt: ts("expires_at"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.badgeId] })],
);

// Photo posts (feed). The image file lives in the uploads store; `image` is its file name there.
export const posts = pgTable(
  "posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    // IMAGE: image = the photo. VIDEO: video = the clip, image = its poster frame. TEXT: caption only.
    // COVER: a karaoke recording (voice + backing track) of song_id, in `audio`; a video cover has video + image instead.
    kind: text("kind").notNull().default("IMAGE"),
    image: text("image"),
    video: text("video"),
    // Original pixel size, so the app shows the media uncropped (null for text and older posts).
    width: integer("width"),
    height: integer("height"),
    caption: text("caption").notNull().default(""),
    audio: text("audio"),
    songId: uuid("song_id").references(() => songs.id),
    // Recorded duets: a cover sings one part (A or B) of a song whose lyrics mark parts. duetOpen = waiting for someone
    // to sing the other part; a finished duet points at the open one it joined (duetOf) and holds both voices.
    part: text("part"),
    duetOpen: boolean("duet_open").notNull().default(false),
    duetOf: uuid("duet_of").references((): AnyPgColumn => posts.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("posts_created").on(t.createdAt),
    index("posts_open_duets").on(t.songId, t.createdAt).where(sql`${t.duetOpen}`),
    index("posts_user").on(t.userId, t.createdAt),
    check("posts_kind", sql`${t.kind} in ('IMAGE', 'VIDEO', 'TEXT', 'COVER')`),
    check("posts_has_content", sql`(${t.kind} = 'TEXT' and ${t.caption} <> '') or (${t.kind} = 'IMAGE' and ${t.image} is not null) or (${t.kind} = 'VIDEO' and ${t.video} is not null and ${t.image} is not null) or (${t.kind} = 'COVER' and ${t.songId} is not null and (${t.audio} is not null or (${t.video} is not null and ${t.image} is not null)))`),
    check("posts_part", sql`${t.part} is null or ${t.part} in ('A', 'B')`),
  ],
);

export const postLikes = pgTable(
  "post_likes",
  {
    postId: uuid("post_id").notNull().references(() => posts.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.userId] })],
);

// Authorised coin sellers. A user applies (PENDING); staff approve or reject.
// Each approved seller has a seller wallet (balance) that staff top up and the seller sells from.
// Two levels only: a top seller (parentId null) can make sub sellers (parentId = that seller); sub sellers can't.
// How a seller takes payment from buyers (shown on the sellers list; each seller picks theirs).
export const SELLER_PAY_METHODS = ["upi", "phonepe", "paytm", "gpay", "jazzcash", "easypaisa", "bkash", "nagad", "bank"] as const;
export const coinSellerStatus = pgEnum("coin_seller_status", ["PENDING", "APPROVED", "REJECTED"]);
export const coinSellers = pgTable(
  "coin_sellers",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id),
    status: coinSellerStatus("status").notNull().default("PENDING"),
    message: text("message").notNull(),
    appliedAt: ts("applied_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
    parentId: uuid("parent_id").references(() => users.id),
    balance: integer("balance").notNull().default(0),
    ledgerTotal: bigint("ledger_total", { mode: "number" }).notNull().default(0), // as walletAccounts.ledgerTotal, for seller_ledger
    payMethods: text("pay_methods").array().notNull().default(sql`'{}'`), // SELLER_PAY_METHODS
  },
  (t) => [
    index("coin_sellers_status").on(t.status),
    index("coin_sellers_parent").on(t.parentId),
    check("seller_balance_non_negative", sql`${t.balance} >= 0`),
    check("seller_not_own_parent", sql`${t.parentId} <> ${t.userId}`),
  ],
);

// Every seller-wallet movement. amount is signed (+ in, - out). kind: MINT (staff top-up), SALE (to a user's main wallet),
// SUB_TOPUP (to a sub seller's wallet), SUB_RETURN (a removed sub seller's balance back to the parent).
export const sellerLedger = pgTable(
  "seller_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sellerId: uuid("seller_id").notNull().references(() => users.id),
    kind: text("kind").notNull(),
    amount: integer("amount").notNull(),
    pricePaise: integer("price_paise"), // MINT: what the seller pays us; null before 2027 (₹8.50 per 1,000 coins)
    counterpartyId: uuid("counterparty_id").references(() => users.id),
    actorId: uuid("actor_id").notNull().references(() => users.id),
    // Set on the sending side of a request so a double-submitted form moves coins once.
    idempotencyKey: text("idempotency_key"),
    balanceAfter: bigint("balance_after", { mode: "number" }), // as walletLedger.balanceAfter
    createdAt: createdAt(),
  },
  (t) => [index("seller_ledger_seller").on(t.sellerId, t.id), uniqueIndex("seller_ledger_idem").on(t.actorId, t.idempotencyKey), index("seller_ledger_time").on(t.createdAt)],
);

// Profile likes: one per liker per profile, never your own.
export const profileLikes = pgTable(
  "profile_likes",
  {
    likerId: uuid("liker_id").notNull().references(() => users.id),
    likedId: uuid("liked_id").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.likerId, t.likedId] }), index("profile_likes_liked").on(t.likedId), check("profile_like_no_self", sql`${t.likerId} <> ${t.likedId}`)],
);

// Who opened whose profile: one row per visitor per profile, bumped on every visit. Only the owner sees it.
export const profileVisits = pgTable(
  "profile_visits",
  {
    visitorId: uuid("visitor_id").notNull().references(() => users.id),
    visitedId: uuid("visited_id").notNull().references(() => users.id),
    visits: integer("visits").notNull().default(1),
    lastVisitedAt: ts("last_visited_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.visitorId, t.visitedId] }), index("profile_visits_visited").on(t.visitedId, t.lastVisitedAt)],
);

// Comments on posts. Deleted with the post.
export const postComments = pgTable(
  "post_comments",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    postId: uuid("post_id").notNull().references(() => posts.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id),
    body: text("body").notNull(),
    mentions: jsonb("mentions").$type<string[]>().notNull().default([]), // userIds tagged with @name in the body
    createdAt: createdAt(),
  },
  (t) => [index("post_comments_post").on(t.postId, t.id)],
);

// Greedy mini-game: one global round every ~38s. resultItem/settledAt are set together, in the payout transaction.
export const greedyRounds = pgTable(
  "greedy_rounds",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    game: text("game").notNull().default("jungle"), // which game's loop owns the round: "jungle" | "galaxy" | "fortune" | "derby" | "food" | "teenpatti" | "lions"; each has its own rounds, history and leaderboard
    number: integer("number").notNull(), // the round number players see: per game, from 1 each India day (id is shared across games and unique)
    betEndsAt: ts("bet_ends_at").notNull(),
    resultItem: integer("result_item"),
    cards: jsonb("cards").$type<number[][]>(), // card games: the three hands (Teen Patti stores the shown card of each from the start)
    settledAt: ts("settled_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("greedy_rounds_unsettled").on(t.id).where(sql`${t.settledAt} is null`),
    index("greedy_rounds_game_created").on(t.game, t.createdAt),
    index("greedy_rounds_game_id").on(t.game, t.id),
  ],
);

// One row per user per item per round; repeat bets add to `amount`.
export const greedyBets = pgTable(
  "greedy_bets",
  {
    roundId: bigint("round_id", { mode: "number" }).notNull().references(() => greedyRounds.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    item: integer("item").notNull(),
    amount: integer("amount").notNull(),
    payout: integer("payout"), // shared-pot games: what this bet paid back (others pay amount × mult)
  },
  (t) => [primaryKey({ columns: [t.roundId, t.userId, t.item] }), check("greedy_bet_positive", sql`${t.amount} > 0`)],
);

// Rocket (crash) game. The crash point is drawn when the round opens, before any bet, and kept secret until the
// crash; `hash` = sha256("<salt>:<crash100>") is shown before launch so players can verify it afterwards.
// Multipliers are stored in hundredths: 245 = 2.45x.
export const rocketRounds = pgTable(
  "rocket_rounds",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    number: integer("number").notNull(), // the round number players see: from 1 each India day (id is unique)
    crash100: integer("crash100").notNull(),
    salt: text("salt").notNull(),
    hash: text("hash").notNull(),
    launchAt: ts("launch_at").notNull(), // betting closes and the flight starts
    crashedAt: ts("crashed_at"), // set with the settlement, in one transaction
    createdAt: createdAt(),
  },
  (t) => [
    index("rocket_rounds_open").on(t.id).where(sql`${t.crashedAt} is null`),
    index("rocket_rounds_created").on(t.createdAt),
    check("rocket_crash_range", sql`${t.crash100} >= 100`),
  ],
);

// One stake per user per bet panel (slot 0 or 1) per round; repeat bets on a panel add to its amount.
// cashed100/payout are set when that panel cashes out (or its auto cash-out fires at settlement).
export const rocketBets = pgTable(
  "rocket_bets",
  {
    roundId: bigint("round_id", { mode: "number" }).notNull().references(() => rocketRounds.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    slot: integer("slot").notNull().default(0),
    amount: integer("amount").notNull(),
    auto100: integer("auto100"),
    cashed100: integer("cashed100"),
    payout: integer("payout"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.roundId, t.userId, t.slot] }),
    check("rocket_bet_positive", sql`${t.amount} > 0`),
    check("rocket_bet_slot", sql`${t.slot} in (0, 1)`),
  ],
);

// Live PK: two live streams head to head. Room A's host invites room B's host; once accepted both rooms show the
// split screen. Each side's score = gift coins received in its own room during [startedAt, endsAt).
export const livePks = pgTable(
  "live_pks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomA: uuid("room_a").notNull().references(() => rooms.id),
    roomB: uuid("room_b").notNull().references(() => rooms.id),
    status: livePkStatus("status").notNull().default("INVITED"),
    minutes: integer("minutes").notNull(),
    startedAt: ts("started_at"),
    endsAt: ts("ends_at"),
    winnerRoom: uuid("winner_room"),
    createdAt: createdAt(),
  },
  (t) => [
    // A room is in at most one pending/running battle at a time (either side).
    uniqueIndex("live_pk_one_open_a").on(t.roomA).where(sql`${t.status} in ('INVITED', 'ACTIVE')`),
    uniqueIndex("live_pk_one_open_b").on(t.roomB).where(sql`${t.status} in ('INVITED', 'ACTIVE')`),
  ],
);

// ---------- CP (relationships) ----------
// LOVE: 1 per user; BESTIE: up to 4; SIBLING: up to 7 (labelled BROTHER or SISTER by whoever proposed).
export const cpType = pgEnum("cp_type", ["LOVE", "BESTIE", "SIBLING"]);
export const cpProposalStatus = pgEnum("cp_proposal_status", ["PENDING", "ACCEPTED", "DECLINED", "EXPIRED", "CANCELLED"]);

// The proposer pays up front (ledger CP_PROPOSAL); declined, expired or cancelled proposals are refunded (CP_REFUND).
export const cpProposals = pgTable(
  "cp_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromId: uuid("from_id").notNull().references(() => users.id),
    toId: uuid("to_id").notNull().references(() => users.id),
    type: cpType("type").notNull(),
    label: text("label"), // SIBLING only: BROTHER | SISTER
    price: integer("price").notNull(),
    status: cpProposalStatus("status").notNull().default("PENDING"),
    expiresAt: ts("expires_at").notNull(),
    respondedAt: ts("responded_at"),
    createdAt: createdAt(),
  },
  (t) => [
    check("cp_not_self", sql`${t.fromId} <> ${t.toId}`),
    uniqueIndex("cp_one_pending_per_pair").on(t.fromId, t.toId).where(sql`${t.status} = 'PENDING'`),
    index("cp_proposals_pending_expiry").on(t.expiresAt).where(sql`${t.status} = 'PENDING'`),
  ],
);

// An active relationship has endedAt null. userA < userB, so a pair of people has one canonical row.
export const cpPairs = pgTable(
  "cp_pairs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userA: uuid("user_a").notNull().references(() => users.id),
    userB: uuid("user_b").notNull().references(() => users.id),
    type: cpType("type").notNull(),
    label: text("label"),
    proposalId: uuid("proposal_id").notNull().references(() => cpProposals.id),
    intimacy: integer("intimacy").notNull().default(0), // CP level points (see lib/cpLevels.ts)
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
    endedBy: uuid("ended_by").references(() => users.id),
  },
  (t) => [
    check("cp_pair_order", sql`${t.userA} < ${t.userB}`),
    // Two people share at most one active relationship, of any type.
    uniqueIndex("cp_pairs_one_active").on(t.userA, t.userB).where(sql`${t.endedAt} is null`),
    index("cp_pairs_a").on(t.userA).where(sql`${t.endedAt} is null`),
    index("cp_pairs_b").on(t.userB).where(sql`${t.endedAt} is null`),
  ],
);

// Capped CP point sources (messages, time together) per pair per India day, so the caps hold.
export const cpPointsDaily = pgTable(
  "cp_points_daily",
  {
    pairId: uuid("pair_id").notNull().references(() => cpPairs.id),
    day: date("day").notNull(),
    source: text("source").notNull(),
    points: integer("points").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pairId, t.day, t.source] })],
);

// ---------- Families ----------
// Anyone can join a family (or, with joinApproval on, ask and wait for an owner/admin to approve); the owner (who paid to create it) appoints admins. A user is in at most one family.
export const familyRole = pgEnum("family_role", ["OWNER", "CO_OWNER", "ADMIN", "MEMBER"]);

export const families = pgTable("families", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: integer("code").notNull().unique().generatedAlwaysAsIdentity({ startWith: 100001 }), // the "Family ID" people see
  name: text("name").notNull(),
  imageUrl: text("image_url"), // /v1/uploads/<file>, set by the owner or an admin
  ownerId: uuid("owner_id").notNull().references(() => users.id),
  joinApproval: boolean("join_approval").notNull().default(false), // on: joining waits for an owner/admin; people they invited skip the wait
  createdAt: createdAt(),
});

// Family levels (admin panel > Family levels): 4 tiers × 5 steps, level 1 to 20 in order. A family's level is the
// highest step whose points it has reached; points = coins its members gifted this India month (since joining), so
// levels start again every month. Each step sets the family's member and admin limits, its badge, and what every
// member gets on reaching it (family_level_grants: once per person, step and month).
export const familyLevels = pgTable("family_levels", {
  level: integer("level").primaryKey(),
  tier: text("tier").$type<"BRONZE" | "SILVER" | "GOLD" | "PLATINUM">().notNull(),
  step: integer("step").notNull(), // 1 to 5 within the tier
  minPoints: bigint("min_points", { mode: "number" }).notNull(),
  maxMembers: integer("max_members").notNull(),
  maxAdmins: integer("max_admins").notNull(),
  maxCoOwners: integer("max_co_owners").notNull().default(1),
  art: text("art"), // games/items/<file>: the step's badge, an SVGA or a picture
  rewards: jsonb("rewards").$type<RewardItem[]>().notNull().default(sql`'[]'::jsonb`),
});

export const familyLevelGrants = pgTable(
  "family_level_grants",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    month: text("month").notNull(), // 2026-12 (India)
    level: integer("level").notNull(),
    grantedAt: ts("granted_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.month, t.level] })],
);

// New-user check-in: 7 days of rewards (admin panel > Check-in). Accounts under 14 days old claim one day per India
// day, in order; a skipped day only waits (no streak reset).
export const checkinDays = pgTable("checkin_days", {
  day: integer("day").primaryKey(), // 1 to 7
  rewards: jsonb("rewards").$type<RewardItem[]>().notNull().default(sql`'[]'::jsonb`),
});

export const checkinClaims = pgTable(
  "checkin_claims",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    day: integer("day").notNull(),
    claimedOn: text("claimed_on").notNull(), // 2026-12-14 (India): one claim a day
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] }), uniqueIndex("checkin_claims_user_date").on(t.userId, t.claimedOn)],
);

// Lucky gift sends. They never go into gift_transactions, so no stats, rankings, diamonds, PK or levels count them.
export const luckyGiftSends = pgTable(
  "lucky_gift_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    giftId: text("gift_id").notNull().references(() => giftCatalog.id),
    recipientIds: uuid("recipient_ids").array().notNull(),
    quantity: integer("quantity").notNull(),
    cost: integer("cost").notNull(),
    win: integer("win").notNull(),
    best: integer("best").notNull(), // highest multiplier hit (0 = nothing)
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("lucky_gift_sends_key").on(t.senderId, t.idempotencyKey), index("lucky_gift_sends_sender").on(t.senderId, t.createdAt),
    index("lucky_gift_sends_room").on(t.roomId, t.createdAt), // seat charisma, room rankings
    index("lucky_gift_sends_recipients").using("gin", t.recipientIds)], // weekly charisma on profiles
);

// Family group chat. Text only; members read the latest page and poll for newer ids.
export const familyMessages = pgTable(
  "family_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    familyId: uuid("family_id").notNull().references(() => families.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id),
    body: text("body").notNull(),
    imageUrl: text("image_url"),
    audioUrl: text("audio_url"),
    audioMs: integer("audio_ms"),
    mentions: jsonb("mentions").$type<string[]>().notNull().default([]), // members tagged with @name in the body
    mentionAll: boolean("mention_all").notNull().default(false), // @All: owner, co-owners and admins only
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("family_messages_family").on(t.familyId, t.id)],
);

// Waiting join requests (families with joinApproval on). Gone once approved, rejected, cancelled, or the user joins any family.
export const familyJoinRequests = pgTable(
  "family_join_requests",
  {
    familyId: uuid("family_id").notNull().references(() => families.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.familyId, t.userId] }), index("family_join_requests_user").on(t.userId)],
);

export const familyMembers = pgTable(
  "family_members",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id), // primary key = one family per user
    familyId: uuid("family_id").notNull().references(() => families.id, { onDelete: "cascade" }),
    role: familyRole("role").notNull().default("MEMBER"),
    joinedAt: ts("joined_at").notNull().defaultNow(),
  },
  (t) => [index("family_members_family").on(t.familyId)],
);

// ---------- Horn Clash ----------
// Each person's Horn Clash record (the game is free: no coins move). Draws count as games, not wins.
export const hornStats = pgTable("horn_stats", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  wins: integer("wins").notNull().default(0),
  games: integer("games").notNull().default(0),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// Voya Racers garage, one row per person: race points (earned only by racing, never coins), the cars they own with
// each car's part levels, the car and colour they race in, and wins.
export const raceGarages = pgTable("race_garages", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  points: integer("points").notNull().default(0),
  dayPoints: integer("day_points").notNull().default(0), // earned on `day` (India), for the daily cap
  day: text("day").notNull().default(""),
  cars: jsonb("cars").$type<Record<string, { engine: number; tyres: number; brakes: number; body: number }>>().notNull().default({ sprinter: { engine: 0, tyres: 0, brakes: 0, body: 0 } }),
  car: text("car").notNull().default("sprinter"),
  color: integer("color").notNull().default(0),
  races: integer("races").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// ---------- Agencies ----------
// Staff create an agency for an owner. Hosts join by applying (with the agency's code) or by accepting the owner's invite;
// the owner approves applications. Leaving: the host asks, and it happens when the owner approves or after 3 months
// with no activity on the account (see services/agencies.ts expireLeaves). Hosts can't leave without the owner otherwise.
export const agencyStatus = pgEnum("agency_status", ["ACTIVE", "SUSPENDED", "CLOSED"]);

// ---------- business team ----------
// Who brought whom, for commission later (services/team.ts): Super Admins (made by the owner) add Admins, BDs, Agencies
// and Coin sellers; Admins add BDs, Agencies and Coin sellers; BDs add Agencies and Coin sellers. Every add waits for
// staff with "team.approve" (the owner's own adds don't). Approving an Agency opens it (agencyName), a Coin seller
// becomes a top seller. One row per person; a rejected add is deleted.
export const teamRole = pgEnum("team_role", ["SUPER_ADMIN", "ADMIN", "BD", "AGENCY", "COIN_SELLER"]);
export const teamStatus = pgEnum("team_status", ["PENDING", "APPROVED"]);
export const teamMembers = pgTable(
  "team_members",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id),
    role: teamRole("role").notNull(),
    parentId: uuid("parent_id").references(() => users.id), // who they're under; null = added by the owner
    status: teamStatus("status").notNull().default("PENDING"),
    agencyName: text("agency_name"), // AGENCY: the agency opened on approval
    addedBy: uuid("added_by").notNull().references(() => users.id),
    decidedBy: uuid("decided_by").references(() => users.id),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [index("team_members_parent").on(t.parentId), index("team_members_status").on(t.status)],
);
// A role someone was offered (team role, an agency from the panel, sub seller): nothing starts until they accept it
// in the app (services/roleOffers.ts). One open offer per person; a new one replaces it.
export const roleOffers = pgTable("role_offers", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  kind: text("kind").$type<"TEAM" | "AGENCY" | "SUB_SELLER">().notNull(),
  role: text("role"), // TEAM: the team role
  agencyName: text("agency_name"),
  agencyKind: text("agency_kind").$type<"AUDIO" | "LIVE">(),
  offeredBy: uuid("offered_by").notNull().references(() => users.id),
  createdAt: createdAt(),
});
// Each team role's badge and frame (admin panel > Team), given on approval like a staff role's look.
export const teamLooks = pgTable("team_looks", {
  role: teamRole("role").primaryKey(),
  badgeId: text("badge_id").references(() => badges.id),
  frameId: text("frame_id").references(() => cosmetics.id),
});
export const agencyHostStatus = pgEnum("agency_host_status", ["APPLIED", "INVITED", "ACTIVE", "LEAVING"]);

export const agencies = pgTable(
  "agencies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: integer("code").notNull().unique().generatedAlwaysAsIdentity({ startWith: 100001 }), // the "Agency ID" people type
    name: text("name").notNull(),
    imageUrl: text("image_url"),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    status: agencyStatus("status").notNull().default("ACTIVE"),
    kind: text("kind").$type<"AUDIO" | "LIVE">().notNull().default("AUDIO"), // which salary sheet its hosts are paid on
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("agencies_one_open_per_owner").on(t.ownerId).where(sql`${t.status} <> 'CLOSED'`)],
);

export const agencyHosts = pgTable(
  "agency_hosts",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id), // primary key = one agency (or request) per host
    agencyId: uuid("agency_id").notNull().references(() => agencies.id),
    status: agencyHostStatus("status").notNull(),
    requestedAt: ts("requested_at").notNull().defaultNow(), // when applied / invited
    joinedAt: ts("joined_at"),
    leaveRequestedAt: ts("leave_requested_at"), // LEAVING: since when they asked
  },
  (t) => [index("agency_hosts_agency").on(t.agencyId, t.status)],
);

// Agency hosts' time on a seat in a live room, sampled every minute (services/hostMonth.ts). One row per continuous
// stretch in one room; muted time counts. Salary rules (shortest stay, 2 h a day) apply when it's read.
export const micSessions = pgTable(
  "mic_sessions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    agencyId: uuid("agency_id").references(() => agencies.id), // the agency they were hosting for
    startedAt: ts("started_at").notNull(),
    lastAt: ts("last_at").notNull(),
  },
  (t) => [index("mic_sessions_user").on(t.userId, t.lastAt)],
);

// ---------- Host salaries and cash ----------
// A host's gift diamonds for one month in one agency: the salary pool. Converting to coins takes from here first
// (`converted`), and that value is taken off the salary. Settlement pays the salary and the rest lapses (settledAt).
export const hostMonths = pgTable(
  "host_months",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    agencyId: uuid("agency_id").notNull().references(() => agencies.id),
    month: date("month").notNull(), // first day of the India month, e.g. 2026-10-01
    earned: bigint("earned", { mode: "number" }).notNull().default(0),
    converted: bigint("converted", { mode: "number" }).notNull().default(0),
    rewards: bigint("rewards", { mode: "number" }).notNull().default(0), // the part of earned that is room rewards: counts for the salary, not for team commission (from January 2027)
    settledAt: ts("settled_at"),
  },
  (t) => [primaryKey({ columns: [t.userId, t.agencyId, t.month] }), check("host_month_converted", sql`${t.converted} <= ${t.earned}`)],
);

// A month's salary payout: started (and finished) by staff after reviewing the sheet. Lines are written as they're paid.
export const salaryRuns = pgTable("salary_runs", {
  month: date("month").primaryKey(),
  startedBy: uuid("started_by").notNull().references(() => users.id),
  startedAt: createdAt(),
  finishedAt: ts("finished_at"),
});

export const salaryLines = pgTable(
  "salary_lines",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    month: date("month").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id),
    agencyId: uuid("agency_id").notNull().references(() => agencies.id),
    kind: text("kind").notNull(), // HOST | OWNER | BD | ADMIN | SUPER_ADMIN (team commission)
    level: integer("level").notNull(),
    diamonds: integer("diamonds").notNull(),
    micMinutes: integer("mic_minutes").notNull(),
    grossPaise: integer("gross_paise").notNull(), // the level's salary (HOST), 10% of the hosts' (OWNER), or the gift price commission is on (team)
    convertedDiamonds: integer("converted_diamonds").notNull(),
    payPaise: integer("pay_paise").notNull(), // after early conversions (paid as coins: × 1.2, see salaryCoins)
    paidIn: text("paid_in").notNull(), // COINS | CASH | NONE
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("salary_lines_once").on(t.month, t.userId, t.agencyId, t.kind)],
);

// Room owners' weekly reward: 10% of the gift coins sent in their room in an India week (Monday start), paid as diamonds once.
export const roomRewards = pgTable(
  "room_rewards",
  {
    week: date("week").notNull(), // the Monday the week began
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    ownerId: uuid("owner_id").notNull().references(() => users.id),
    giftCoins: bigint("gift_coins", { mode: "number" }).notNull(),
    rewardCoins: bigint("reward_coins", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.week, t.roomId] })],
);

// Withdrawable money (host salaries taken as cash, owner bonuses), in paise.
export const cashAccounts = pgTable(
  "cash_accounts",
  {
    userId: uuid("user_id").primaryKey().references(() => users.id),
    balancePaise: integer("balance_paise").notNull().default(0),
  },
  (t) => [check("cash_non_negative", sql`${t.balancePaise} >= 0`)],
);

// Append-only. kind: SALARY | AGENCY_BONUS | WITHDRAWAL | WITHDRAWAL_RETURNED.
export const cashLedger = pgTable(
  "cash_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    kind: text("kind").notNull(),
    amountPaise: integer("amount_paise").notNull(),
    referenceType: text("reference_type").notNull(),
    referenceId: text("reference_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("cash_ledger_user").on(t.userId, t.id)],
);

export const payoutDetails = pgTable("payout_details", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  accountName: text("account_name").notNull(),
  accountNumber: text("account_number").notNull(),
  ifsc: text("ifsc").notNull(),
  updatedAt: createdAt(),
});

export const withdrawalStatus = pgEnum("withdrawal_status", ["PENDING", "PAID", "REJECTED"]);
// The amount leaves the cash balance when requested; a rejection returns it. Bank details are copied in as they were.
export const withdrawals = pgTable(
  "withdrawals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    amountPaise: integer("amount_paise").notNull(),
    accountName: text("account_name").notNull(),
    accountNumber: text("account_number").notNull(),
    ifsc: text("ifsc").notNull(),
    status: withdrawalStatus("status").notNull().default("PENDING"),
    note: text("note"), // staff: payment reference, or why it was rejected
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
    decidedBy: uuid("decided_by").references(() => users.id),
  },
  (t) => [uniqueIndex("withdrawals_one_open").on(t.userId).where(sql`${t.status} = 'PENDING'`), index("withdrawals_status").on(t.status, t.createdAt)],
);

// The newest message from `peerId` that `userId` has seen; anything after it is unread.
export const dmReads = pgTable(
  "dm_reads",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    peerId: uuid("peer_id").notNull().references(() => users.id),
    lastReadId: bigint("last_read_id", { mode: "number" }).notNull().default(0),
    // Seen ticks for the sender (peerId): the newest of their messages that reached userId's phone, and that userId read.
    lastDeliveredId: bigint("last_delivered_id", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.userId, t.peerId] })],
);

// Admin panel edits to the gift catalog: who changed which fields, from what to what ({ field: [before, after] }).
export const giftChanges = pgTable(
  "gift_changes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    giftId: text("gift_id").notNull().references(() => giftCatalog.id),
    actorId: uuid("actor_id").notNull().references(() => users.id),
    changes: jsonb("changes").$type<Record<string, [unknown, unknown]>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("gift_changes_gift").on(t.giftId, t.createdAt)],
);

// Support chats, kept on the server (unlike DMs) so every staff member with access sees the whole conversation.
// One thread per user per desk: GENERAL (all staff answer) and SVIP (active SVIP users; owner and admins answer).
export const supportDesk = pgEnum("support_desk", ["GENERAL", "SVIP"]);
export const supportThreads = pgTable(
  "support_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    desk: supportDesk("desk").notNull(),
    open: boolean("open").notNull().default(true), // waiting for staff: the user wrote last
    lastMessageAt: ts("last_message_at").notNull().defaultNow(),
    lastStaffId: uuid("last_staff_id").references(() => users.id), // who answered last
    userLastReadId: bigint("user_last_read_id", { mode: "number" }).notNull().default(0), // staff replies after this are unread
    // Ticket style: an official marks it resolved; the user writing again reopens it.
    resolvedAt: ts("resolved_at"),
    resolvedBy: uuid("resolved_by").references(() => users.id),
  },
  (t) => [uniqueIndex("support_threads_user_desk").on(t.userId, t.desk), index("support_threads_queue").on(t.desk, t.open, t.lastMessageAt)],
);
export const supportMessages = pgTable(
  "support_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    threadId: uuid("thread_id").notNull().references(() => supportThreads.id),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    fromStaff: boolean("from_staff").notNull(),
    body: text("body").notNull(),
    imageUrl: text("image_url"),
    clientMessageId: text("client_message_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("support_messages_client").on(t.senderId, t.clientMessageId), index("support_messages_thread").on(t.threadId, t.id)],
);

// Officials tagged into a support conversation (by whoever is answering it): they can read and reply to it, even
// without that desk's switch, and it shows under Tagged on their Support desk.
export const supportTags = pgTable(
  "support_tags",
  {
    threadId: uuid("thread_id").notNull().references(() => supportThreads.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    taggedBy: uuid("tagged_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.threadId, t.userId] }), index("support_tags_user").on(t.userId, t.createdAt)],
);

// Events: time-limited campaigns made in the admin panel; any number can run at once, each with its own banner, page,
// leaderboards, tasks and (optionally) a gift category that shows only while it's live. Everything about an event is
// data (config), so new events need no app update. Live = published and now within [startsAt, endsAt).
// Home carousel placement for event banners and notices: the Live tab, the Rooms tab, or both.
export type HomeTab = "BOTH" | "LIVE" | "ROOMS";
// A prize is any mix of items (built by drag and drop in the panel). Days: how long it lasts; null = forever.
export type RewardItem =
  | { type: "COINS"; amount: number }
  | { type: "BADGE"; id: string; days: number | null }
  | { type: "ITEM"; id: string; days: number | null } // a frame, chat bubble or entry effect (cosmetics)
  | { type: "SPECIAL_ID"; days: number | null } // a voucher: the winner picks their own Special ID
  | { type: "SVIP"; tier: number; days: number }
  | { type: "GIFT"; id: string; count: number }; // gifts into the Bag (gift_bag)
export type EventReward = { items: RewardItem[] };
export type EventMetric = "GIFTS_SENT" | "GIFTS_RECEIVED" | "ROOM_GIFTS" | "RECHARGE" | "GAME_WINS" | "CP_POINTS" | "REFERRALS"; // REFERRALS: friends invited (counted), boards only
export type EventGame = "ALL" | "GREEDY_JUNGLE" | "GREEDY_GALAXY" | "ROCKET" | "SLOT" | "ROULETTE" | "MAHJONG" | "GOAT";
// Optional limits on what counts: which gifts, and who can take part.
export type EventFilter =
  | { type: "EVENT_GIFTS" } // only the event's own gift category
  | { type: "GIFT_CATEGORIES"; ids: number[] }
  | { type: "HOSTS_ONLY" } // agency hosts
  | { type: "JOINED_AFTER"; date: string } // YYYY-MM-DD, India time
  | { type: "MIN_LEVEL"; level: number };
// What a leaderboard or task counts: coins of gifts (sent, received, per room), coins from recharges, game winnings
// (one game or all), or CP points (pairs; both partners share the prize). Filters narrow it.
export type EventCounting = { metric: EventMetric; game: EventGame; filters: EventFilter[] };
export type EventConfig = {
  page: { headerUrl: string | null; color: string; description: string; rules: string };
  // Leaderboards: ranks shown and prizes by rank range; `min`: the score a rank needs to win its prize (so a tiny total
  // can't take a top prize).
  boards: (EventCounting & { id: string; title: string; size: number; rewards: (EventReward & { from: number; to: number; min?: number })[] })[];
  // Tasks: a per-user target over the event, or each day (India time) if daily. Never CP (a pair isn't one person).
  tasks: (EventCounting & { id: string; title: string; target: number; daily: boolean; reward: EventReward })[];
};
export type EventRepeat = "NONE" | "WEEKLY" | "MONTHLY";
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    published: boolean("published").notNull().default(false), // drafts are seen by staff only
    bannerUrl: text("banner_url"), // games/events/<file>: wide, for the home/live lists
    roomBannerUrl: text("room_banner_url"), // games/events/<file>: square or tall, the small card inside rooms
    bannerHome: boolean("banner_home").notNull().default(true),
    bannerRoom: boolean("banner_room").notNull().default(true),
    homeTab: text("home_tab").$type<HomeTab>().notNull().default("BOTH"), // which home tab shows the banner
    sortOrder: integer("sort_order").notNull().default(0),
    giftCategoryId: integer("gift_category_id").references(() => giftCategories.id), // event gifts: shown only while live
    config: jsonb("config").$type<EventConfig>().notNull(),
    paidOutAt: ts("paid_out_at"), // rewards approved
    // Weekly/monthly: when this period ends the server opens the next one (same look, fresh boards); repeatedInto = it.
    repeat: text("repeat").$type<EventRepeat>().notNull().default("NONE"),
    repeatedInto: uuid("repeated_into"),
    createdAt: createdAt(),
  },
  (t) => [index("events_window").on(t.published, t.startsAt, t.endsAt), check("event_window", sql`${t.endsAt} > ${t.startsAt}`)],
);
// Rewards given out when staff approved an event's payouts; one row per user per prize (source), so nothing pays twice.
export const eventPayouts = pgTable(
  "event_payouts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    eventId: uuid("event_id").notNull().references(() => events.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    source: text("source").notNull(), // "board:<id>:<rank>" or "task:<id>" / "task:<id>:<YYYY-MM-DD>"
    reward: jsonb("reward").$type<EventReward>().notNull(),
    approvedBy: uuid("approved_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("event_payouts_once").on(t.eventId, t.userId, t.source)],
);

// Daily/weekly task rewards claimed (lib/tasks.ts). subjectId: the user (USER tasks) or their room (ROOM tasks; the
// points add to the room's level). period: the India-time day, or the Monday of the week. One claim per task per period.
export const taskClaims = pgTable(
  "task_claims",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    taskId: text("task_id").notNull(),
    subjectId: uuid("subject_id").notNull(),
    period: text("period").notNull(), // YYYY-MM-DD
    points: integer("points").notNull(),
    claimedBy: uuid("claimed_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("task_claims_once").on(t.subjectId, t.taskId, t.period)],
);

// Notices: announcements made in the admin panel (hiring, requirements, news). Shown in the home carousel between
// startsAt and endsAt; tapping opens the full text. `inInbox`: also listed under the inbox Notices tile (kept after
// the carousel stops showing it).
export const notices = pgTable(
  "notices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    imageUrl: text("image_url"), // games/events/<file>; none: the app draws the slide
    page: text("page").$type<NoticePage>(), // its home banner opens this designed page (lib/noticePages.ts) instead of the text
    color: text("color").notNull().default("#08C9D9"),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    published: boolean("published").notNull().default(false),
    inInbox: boolean("in_inbox").notNull().default(false),
    inCarousel: boolean("in_carousel").notNull().default(true), // false: inbox only, never a home banner
    // A personal message (e.g. "You received..."): only this user sees it, in their inbox; never in the carousel.
    userId: uuid("user_id").references(() => users.id),
    homeTab: text("home_tab").$type<HomeTab>().notNull().default("BOTH"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("notices_window").on(t.published, t.startsAt, t.endsAt), check("notice_window", sql`${t.endsAt} > ${t.startsAt}`)],
);

// Prize items people own (frames, chat bubbles, entry effects); expiresAt null = forever.
export const userCosmetics = pgTable(
  "user_cosmetics",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    cosmeticId: text("cosmetic_id").notNull().references(() => cosmetics.id),
    grantedAt: ts("granted_at").notNull().defaultNow(),
    expiresAt: ts("expires_at"),
    fromRole: text("from_role"), // given with a staff role (its frame): taken away again with the role
  },
  (t) => [primaryKey({ columns: [t.userId, t.cosmeticId] })],
);

// 8 Ball Pool cues bought in the game's cue shop (lib/poolCues.ts lists them). equipped: the one they play with
// (at most one per person; none or an expired one = the basic cue).
export const poolCuesOwned = pgTable(
  "pool_cues_owned",
  {
    userId: uuid("user_id").notNull().references(() => users.id),
    cueId: text("cue_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    equipped: boolean("equipped").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.userId, t.cueId] })],
);

// SVIP given as a prize: the tier counts until expiresAt, on top of SVIP from recharges (the higher one applies).
export const svipGrants = pgTable(
  "svip_grants",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    tier: integer("tier").notNull(),
    expiresAt: ts("expires_at").notNull(),
    source: text("source").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("svip_grants_user").on(t.userId, t.expiresAt), check("svip_grant_tier", sql`${t.tier} between 1 and 9`)],
);

// A won Special ID: the winner picks any free ID in the app before claimBy; it lasts `days` (null = forever).
export const specialIdVouchers = pgTable(
  "special_id_vouchers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    days: integer("days"),
    claimBy: ts("claim_by").notNull(),
    usedAt: ts("used_at"),
    specialId: text("special_id"), // the ID asked for (set with usedAt); it only becomes theirs once approved
    approvedAt: ts("approved_at"), // the owner's OK (admin panel > Special IDs); null while waiting
    decidedBy: uuid("decided_by").references(() => users.id),
    source: text("source").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("special_id_vouchers_user").on(t.userId)],
);

// Coins and items the owner gave someone directly (admin panel > Give to user), with the reason; the receipt.
export const adminGrants = pgTable(
  "admin_grants",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    items: jsonb("items").$type<RewardItem[]>().notNull(),
    reason: text("reason").notNull(),
    grantedBy: uuid("granted_by").notNull().references(() => users.id),
    failures: jsonb("failures").$type<string[]>().notNull().default([]),
    // Revoked (admin panel > Give to user): when, by whom, and how many coins came back (the rest was already spent).
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by").references(() => users.id),
    revokedCoins: integer("revoked_coins"),
    createdAt: createdAt(),
  },
  (t) => [index("admin_grants_created").on(t.createdAt)],
);

// Staff took coins, a badge or an item back from someone (admin panel > Users > Deduct), with the reason. Coins also get
// an ADMIN_DEDUCT ledger row pointing here.
export const adminDeductions = pgTable(
  "admin_deductions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id),
    coins: bigint("coins", { mode: "number" }).notNull().default(0),
    badgeId: text("badge_id"),
    cosmeticId: text("cosmetic_id"),
    reason: text("reason").notNull(),
    deductedBy: uuid("deducted_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("admin_deductions_user").on(t.userId, t.id)],
);

// Staff roles, made in the admin panel > Roles: a name and colour, access switches (lib/permissions.ts), and the look
// everyone in the role gets: the official tick in the role's colour (if showTag), a badge, a frame. "OWNER" is fixed.
// V tag types (admin panel > V tags): a verification mark's name and colour (the "V" on it is always white).
export const vTags = pgTable("v_tags", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  color: text("color").notNull(),
  description: text("description").notNull().default(""), // shown when someone taps the tag in the app
  sortOrder: integer("sort_order").notNull().default(100),
  createdAt: createdAt(),
});

export const staffRoles = pgTable("staff_roles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  color: text("color").notNull().default("#1D9BF0"),
  permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
  showTag: boolean("show_tag").notNull().default(true),
  badgeId: text("badge_id").references(() => badges.id),
  frameId: text("frame_id").references(() => cosmetics.id),
  sortOrder: integer("sort_order").notNull().default(100),
  createdAt: createdAt(),
});

// SVIP animations by tier (admin panel > SVIP): the entry banner, seat medal, name shimmer and profile title badge each
// tier plays. The app reads this list, so a new design needs no app update. No row: that tier has none.
// fullEntry: optional full-screen entrance, only tiers given one. waves: the ripple around a seat while its SVIP talks.
// label: the small SVIP pill (a picture) shown next to names.
export type SvipFxKind = "entry" | "fullEntry" | "seat" | "name" | "badge" | "waves" | "label";
export const svipAssets = pgTable(
  "svip_assets",
  {
    kind: text("kind").$type<SvipFxKind>().notNull(),
    tier: integer("tier").notNull(),
    svga: text("svga").notNull(), // games/fx/svip/... (built in) or games/items/<file> (uploaded: an SVGA or a picture)
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.tier] }), check("svip_asset_tier", sql`${t.tier} between 1 and 9`)],
);

// Love CP entrances by CP level (admin panel > SVIP): plays full screen for the room when one Love CP partner enters
// a room the other is already in. No row: that level has none.
// Love CP card backdrops (admin panel > SVIP > Love CP): each row plays from its level up to the next row's level.
export const cpBackdrops = pgTable(
  "cp_backdrops",
  {
    fromLevel: integer("from_level").primaryKey(),
    svga: text("svga").notNull(), // games/fx/cp/<file> as shipped, or games/items/<file> once replaced in the panel
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [check("cp_backdrop_level", sql`${t.fromLevel} between 1 and 15`)],
);
export const cpEntryEffects = pgTable(
  "cp_entry_effects",
  {
    level: integer("level").primaryKey(),
    svga: text("svga").notNull(), // games/items/<file>: an SVGA or a picture
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [check("cp_entry_level", sql`${t.level} between 1 and 15`)],
);

// Splash screens (admin panel > Splash screens): full-screen artwork the app shows on opening, between startsAt and
// endsAt (several live at once take turns). Tapping can open an event, notice, room, profile or website. None live:
// the app's default start screen.
export type SplashAction = { type: "event" | "notice" | "room" | "profile" | "url"; target: string; label?: string };
export const splashes = pgTable(
  "splashes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    art: text("art").notNull(), // games/items/<file>: an SVGA or a picture
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    action: jsonb("action").$type<SplashAction>(),
    sortOrder: integer("sort_order").notNull().default(0),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: uuid("created_by").notNull().references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index("splashes_window").on(t.enabled, t.endsAt), check("splash_window", sql`${t.endsAt} > ${t.startsAt}`)],
);

// Who may send an emote, set in the admin panel > Emotes. No row (or 0 / 0): everyone. Both set: both are needed.
export const emoteRules = pgTable("emote_rules", {
  emote: text("emote").primaryKey(), // the key from services/chat.ts EMOTES
  minLevel: integer("min_level").notNull().default(0),
  minSvip: integer("min_svip").notNull().default(0),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// Feature switches, flipped in the admin panel (Feature switches). A key with no row is off, so new features ship hidden.
export const featureFlags = pgTable("feature_flags", {
  key: text("key").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// Karaoke songs, uploaded in the admin panel (licensing is the operator's). Files live in uploadsDir and are served at
// /v1/uploads/<name>. lyrics: LRC text, line times "[mm:ss.xx]" and optional word times "<mm:ss.xx>".
export const songs = pgTable("songs", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  artist: text("artist").notNull().default(""),
  cover: text("cover"), // image file name
  track: text("track").notNull(), // the backing track (no vocals): what the singer sings over
  original: text("original"), // the song with vocals, for learning it; null = none
  lyrics: text("lyrics").notNull(),
  durationMs: integer("duration_ms"), // from the last lyric line when not given
  enabled: boolean("enabled").notNull().default(true),
  // Added by a user and waiting for staff approval (hidden until then: enabled stays false). Approving or hiding it clears this.
  pending: boolean("pending").notNull().default(false),
  plays: integer("plays").notNull().default(0),
  genres: text("genres").array().notNull().default(sql`'{}'::text[]`), // from GENRES in services/songs.ts, one or more; empty = not tagged yet (shows under Other)
  voice: text("voice"), // male | female | duet; null = not tagged yet
  uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }), // who added it (null: older songs, or the account is gone)
  createdAt: createdAt(),
});

// Karaoke: the songs each person starred (their Favorites) and sang (their Recents, newest first).
export const songFavorites = pgTable(
  "song_favorites",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    songId: uuid("song_id").notNull().references(() => songs.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.songId] })],
);
export const songSings = pgTable(
  "song_sings",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    songId: uuid("song_id").notNull().references(() => songs.id, { onDelete: "cascade" }),
    lastAt: ts("last_at").notNull().defaultNow(),
    times: integer("times").notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.userId, t.songId] }), index("song_sings_recent").on(t.userId, t.lastAt)],
);

// Goat Dash runs (services/goatDash.ts): the bet is taken when the run starts (GOAT_BET), the win paid on cash-out or
// at the last lane (GOAT_WIN), both referencing the run id. One open run per player; it waits for them if they leave.
export const goatRuns = pgTable(
  "goat_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id),
    level: text("level").$type<"EASY" | "MEDIUM" | "HARD" | "EXTREME">().notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    lane: integer("lane").notNull().default(0), // lanes crossed safely
    status: text("status").$type<"OPEN" | "LOST" | "CASHED">().notNull().default("OPEN"),
    payout: bigint("payout", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
    endedAt: ts("ended_at"),
  },
  (t) => [
    uniqueIndex("goat_runs_one_open").on(t.userId).where(sql`${t.status} = 'OPEN'`),
    index("goat_runs_user").on(t.userId, t.createdAt),
  ],
);

// Lucky pockets: someone drops coins in a room, split into random shares at drop time (`left`, popped one per grab).
// Opens at once; whatever nobody grabs within 5 minutes goes back to the sender (services/luckyPocket.ts).
export const luckyPocketStatus = pgEnum("lucky_pocket_status", ["OPEN", "EMPTY", "REFUNDED"]);
export const luckyPockets = pgTable(
  "lucky_pockets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id").notNull().references(() => rooms.id),
    senderId: uuid("sender_id").notNull().references(() => users.id),
    coins: integer("coins").notNull(),
    shares: integer("shares").notNull(),
    left: jsonb("left").$type<number[]>().notNull(), // the shares not grabbed yet
    status: luckyPocketStatus("status").notNull().default("OPEN"),
    idempotencyKey: text("idempotency_key").notNull(),
    opensAt: ts("opens_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("lucky_pockets_key").on(t.senderId, t.idempotencyKey),
    index("lucky_pockets_open_room").on(t.roomId).where(sql`${t.status} = 'OPEN'`),
    index("lucky_pockets_open_expiry").on(t.expiresAt).where(sql`${t.status} = 'OPEN'`),
  ],
);
export const luckyPocketGrabs = pgTable(
  "lucky_pocket_grabs",
  {
    pocketId: uuid("pocket_id").notNull().references(() => luckyPockets.id),
    userId: uuid("user_id").notNull().references(() => users.id),
    amount: integer("amount").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.pocketId, t.userId] })],
);

// ---------- Banned words ----------
// The list (admin panel > Banned words; lib/wordFilter.ts matches it), and every message it stopped (services/wordFilter.ts).
export const bannedWords = pgTable("banned_words", {
  id: uuid("id").primaryKey().defaultRandom(),
  word: text("word").notNull().unique(),
  whole: boolean("whole").notNull().default(false), // true: only as a whole word; false: anywhere, even inside words
  createdAt: ts("created_at").notNull().defaultNow(),
});
export const wordHits = pgTable(
  "word_hits",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    place: text("place").notNull(), // ROOM_CHAT, DM, FAMILY_CHAT, NAME, BIO, ROOM, CAPTION, FAMILY_NAME
    text: text("text").notNull(),
    word: text("word").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("word_hits_user_time").on(t.userId, t.createdAt)],
);


// Referrals: a new user who entered someone's invite code while finishing their profile (at most one per new user).
// The new user always gets inviteeCoins; the inviter gets inviterCoins only when `counted`: not when the phone already
// completed a counted referral, is the inviter's own phone, or sent no device ID (reason says which).
export const referrals = pgTable(
  "referrals",
  {
    inviteeId: uuid("invitee_id").primaryKey().references(() => users.id),
    inviterId: uuid("inviter_id").notNull().references(() => users.id),
    deviceId: text("device_id"),
    counted: boolean("counted").notNull(),
    reason: text("reason"), // SAME_DEVICE | INVITER_DEVICE | NO_DEVICE; null when counted
    inviteeCoins: integer("invitee_coins").notNull(),
    inviterCoins: integer("inviter_coins").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("referrals_inviter").on(t.inviterId, t.createdAt), index("referrals_device").on(t.deviceId), index("referrals_time").on(t.createdAt)],
);

// The joining bonus for people who join without an invite code: one per phone (the unique device), and never on a
// phone that already got an invite reward (services/referrals.ts).
export const joinBonuses = pgTable("join_bonuses", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  deviceId: text("device_id").notNull().unique(),
  coins: integer("coins").notNull(),
  createdAt: createdAt(),
});

// The first recharge offer (services/recharge.ts): extra coins on someone's first ever purchase, once per account and per phone.
export const firstRechargeBonuses = pgTable("first_recharge_bonuses", {
  userId: uuid("user_id").primaryKey().references(() => users.id),
  deviceId: text("device_id").notNull().unique(),
  rechargeId: uuid("recharge_id").notNull().references(() => recharges.id),
  coins: integer("coins").notNull(),
  createdAt: createdAt(),
});

// Each phone's Firebase push token and who's signed in on it (services/push.ts).
export const pushTokens = pgTable("push_tokens", {
  token: text("token").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("push_tokens_user").on(t.userId)]);

// Settings the owner changes in the admin panel, one JSON value per key (e.g. "referral").
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// Every change staff and business-team members make through the API (services/audit.ts; admin panel > Audit log).
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actorId: uuid("actor_id").notNull().references(() => users.id),
    role: text("role").notNull(), // their staff role's name, or team role, when they did it
    method: text("method").notNull(),
    path: text("path").notNull(),
    body: jsonb("body"), // what they sent, secrets blanked, cut to a few KB; null for uploads
    status: integer("status").notNull(),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_time").on(t.createdAt), index("audit_log_actor").on(t.actorId, t.createdAt)],
);
