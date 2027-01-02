import { teamRoleOf } from "../services/team";
import { gameLevelLockOn, gamesOn } from "../services/flags";
import { and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import { db, isUniqueViolation, pgCode } from "../db";
import * as referrals from "../services/referrals";
import { agencies, blocks, pushTokens, coinSellers, cosmetics, cpPairs, directMessages, dmReads, families, familyMembers, follows, payoutDetails, postComments, postLikes, posts, profileLikes, profileVisits, reports, roomAdmins, roomParticipants, rooms, SPECIAL_ID_STYLES, SYSTEM_PHONE, userSessions, users } from "../db/schema";
import { json, requireAuth, schemas, type Env } from "../http";
import { io, isOnline, userChannel } from "../io";
import { AppError } from "../lib/errors";
import { impersonatingBio, reservedName } from "../lib/impersonation";
import { ageOn, INTERESTS, MAX_COVERS, MAX_INTERESTS, MAX_PINNED_BADGES, MIN_AGE } from "../lib/profileOptions";
import { mediaExt, store } from "./posts";
import { levelInfo } from "../lib/levels";
import { rateLimit } from "../lib/rateLimit";
import { changePhone, linkGoogle, linkPhone, logoutEverywhere, logoutKeepingQuickSignIn, quickSignIn, refresh, requestOtp, revokeSession, verifyCurrentPhone, verifyGoogle, verifyOtp } from "../services/auth";
import { dropToken, saveToken, sendPush } from "../services/push";
import { activeBadges, badgeCatalog } from "../services/badges";
import { giftSenders, lightupsOf, weeklyGiftPeople, weeklyGiftStats } from "../services/gifts";
import { onBlock, relationshipsOf } from "../services/cp";
import { myFamily } from "../services/families";
import { pushDm } from "../services/dmPush";
import { ejectBlocked, findRoomByNumber, refreshOwnerRooms, shownSpecialId, userSummary } from "../services/rooms";
import { cosmeticMinSvip, hiddenIdentities, isHiddenIdentity, maskHidden, refreshHiddenIdentities, SVIP_PERKS, TOP_TIER, svipOf, svipSql, svipStatus, visibleAvatar, wearable } from "../services/svip";
import { claimSpecialId, openVouchers, ownedCosmetics, ownsCosmetic } from "../services/items";
import { permissionsOf, publicRoles } from "../services/roles";
import { nameError, normalizeName } from "../lib/displayName";
import { listVTags } from "../services/vTags";
import { COINS_PER_DOLLAR } from "../lib/money";
import { HOME_COUNTRY, listCountries, nextPublicId, setCountry } from "../services/countries";
import { assertClean } from "../services/wordFilter";

// No country code typed = India: "98765 43210", "098765-43210" and "919876543210" all become +919876543210.
export const withCountryCode = (v: unknown) => {
  if (typeof v !== "string") return v;
  const p = v.replace(/[\s\-().]/g, "");
  if (p.startsWith("+")) return p;
  if (/^0?[6-9]\d{9}$/.test(p)) return "+91" + p.slice(-10);
  if (/^91[6-9]\d{9}$/.test(p)) return "+" + p;
  return p;
};
// India (+91): exactly a 10-digit mobile number, so "+91" typed into the number can't make "+9191..." accounts.
const phone = z.preprocess(withCountryCode, z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, "E.164 phone number, e.g. +919876543210")
  .refine((p) => !p.startsWith("+91") || /^\+91[6-9]\d{9}$/.test(p), "Enter your 10-digit mobile number without +91"));
const publicUser = (u: typeof users.$inferSelect) => ({
  userId: u.id,
  publicId: u.publicId,
  specialId: u.specialId,
  specialIdStyle: u.specialIdStyle,
  displayName: u.displayName,
  avatarUrl: u.avatarUrl,
  bio: u.bio,
  gender: u.gender,
  birthday: u.birthday,
  hometown: u.hometown,
  country: u.country,
  interests: u.interests,
  coverUrls: u.coverUrls,
  status: u.status,
  staffRole: u.staffRole,
  vTag: u.vTags[0] ?? null, // the one shown on pictures and next to names
  vTags: u.vTags, // all of them: the profile page lists every one
  level: levelInfo(u.xp),
});

export const account = new Hono<Env>();

account.post("/auth/otp/request", async (c) => c.json(await requestOtp((await json(c, z.object({ phone }))).phone)));

// The website says so in a header; anything else is a phone (see signOutOtherPhones).
const clientOf = (c: { req: { header(name: string): string | undefined } }) => (c.req.header("x-voya-client") === "web" ? "web" : "app");

account.post("/auth/otp/verify", async (c) => {
  const b = await json(c, z.object({ phone, code: z.string().regex(/^\d{6}$/) }));
  const { user, ...tokens } = await verifyOtp(b.phone, b.code, clientOf(c));
  return c.json({ user: publicUser(user), ...tokens });
});

account.post("/auth/google", async (c) => {
  const { user, ...tokens } = await verifyGoogle((await json(c, z.object({ idToken: z.string().min(1).max(4096) }))).idToken, clientOf(c));
  return c.json({ user: publicUser(user), ...tokens });
});

account.post("/auth/refresh", async (c) => c.json(await refresh((await json(c, z.object({ refreshToken: z.string().min(1) }))).refreshToken)));

// One-tap sign-in on the phone that logged out (the token from /auth/logout with remember).
account.post("/auth/quick", async (c) => {
  const { user, ...tokens } = await quickSignIn((await json(c, z.object({ quickToken: z.string().min(20).max(100) }))).quickToken);
  return c.json({ user: publicUser(user), ...tokens });
});

account.use("/auth/logout-all", requireAuth);
account.post("/auth/logout-all", async (c) => (await logoutEverywhere(c.get("user").id), c.json({ ok: true })));

account.use("/auth/logout", requireAuth);
// remember: the phone keeps a one-tap sign-in token (not when deleting the account or on the website).
account.post("/auth/logout", async (c) => {
  const { remember } = z.object({ remember: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
  const quickToken = remember ? await logoutKeepingQuickSignIn(c.get("sessionId")) : (await revokeSession(c.get("sessionId")), undefined);
  io.in(userChannel(c.get("user").id)).disconnectSockets();
  return c.json({ ok: true, quickToken });
});

account.use("/me/*", requireAuth);
account.use("/me", requireAuth);
account.use("/users/*", requireAuth);
account.use("/reports", requireAuth);

account.get("/me", async (c) => {
  const u = c.get("user");
  // Sign-in methods are private: only you see your phone and whether Google is linked.
  // Staff also get their role's switches (the panel shows only their menus; the app only their powers).
  return c.json({ ...publicUser(u), avatarUrl: visibleAvatar(u.avatarUrl, await svipOf(u.id)), phone: u.phone, googleLinked: !!u.googleSub, permissions: await permissionsOf(u), games: await gamesOn(), gameLevelLock: await gameLevelLockOn(), teamRole: await teamRoleOf(u.id), coinsPerDollar: COINS_PER_DOLLAR }); // games: the coin games are switched on; teamRole: approved business team role (My team)
});

// Staff roles' names, colours and whether they show the official tick (the app draws staff ticks from this).
account.get("/staff-roles", requireAuth, async (c) => c.json({ roles: await publicRoles() }));
account.get("/countries", requireAuth, async (c) => c.json({ countries: await listCountries() }));
account.get("/v-tags", requireAuth, async (c) => c.json({ vTags: await listVTags() }));

account.post("/me/link/phone", async (c) => {
  const b = await json(c, z.object({ phone, code: z.string().regex(/^\d{6}$/) }));
  const u = await linkPhone(c.get("user").id, b.phone, b.code);
  return c.json({ phone: u.phone, googleLinked: !!u.googleSub });
});

account.post("/me/phone/verify-current", async (c) => {
  const b = await json(c, z.object({ code: z.string().regex(/^\d{6}$/) }));
  return c.json({ changeToken: await verifyCurrentPhone(c.get("user"), b.code) });
});

account.post("/me/phone/change", async (c) => {
  const b = await json(c, z.object({ changeToken: z.string().min(1).max(1024), phone, code: z.string().regex(/^\d{6}$/) }));
  const u = await changePhone(c.get("user").id, b.changeToken, b.phone, b.code);
  return c.json({ phone: u.phone, googleLinked: !!u.googleSub });
});

account.post("/me/link/google", async (c) => {
  const b = await json(c, z.object({ idToken: z.string().min(1).max(4096) }));
  const u = await linkGoogle(c.get("user").id, b.idToken);
  return c.json({ phone: u.phone, googleLinked: !!u.googleSub });
});
// Delete my account (Play policy: in the app and at voyalive.tech/delete-account). The row stays, emptied, so gift,
// wallet and salary records still add up: name, photos, sign-ins, follows, posts and messages go now; the phone or
// Google account can sign up fresh afterwards. Anything that others depend on must be handed over first.
account.delete("/me", async (c) => {
  const me = c.get("user");
  if (me.staffRole) throw new AppError("STAFF_ACCOUNT", 409, "Staff accounts are removed by the owner");
  const [fam] = await db.select({ id: families.id }).from(families).where(eq(families.ownerId, me.id)).limit(1);
  if (fam) throw new AppError("OWNS_FAMILY", 409, "Disband your family first");
  const [ag] = await db.select({ id: agencies.id }).from(agencies).where(and(eq(agencies.ownerId, me.id), ne(agencies.status, "CLOSED"))).limit(1);
  if (ag) throw new AppError("OWNS_AGENCY", 409, "Your agency has to be closed first. Contact support");
  const [seller] = await db.select({ id: coinSellers.userId }).from(coinSellers).where(and(eq(coinSellers.userId, me.id), eq(coinSellers.status, "APPROVED"))).limit(1);
  if (seller) throw new AppError("COIN_SELLER", 409, "Coin seller accounts are closed by support. Contact support");
  const id = me.id;
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        phone: null, googleSub: null, email: null, displayName: null, avatarUrl: null, bio: null, coverUrls: [], birthday: null, hometown: null, interests: [], gender: null,
        pinnedBadges: [], specialId: null, specialIdExpiresAt: null, avatarFrameId: null, cardDecorId: null, chatBubbleId: null, entryEffectId: null, seatSkinId: null,
        status: "BANNED", bannedUntil: null, banReason: "Account deleted", updatedAt: new Date(),
      })
      .where(eq(users.id, id));
    await tx.update(userSessions).set({ revokedAt: new Date() }).where(and(eq(userSessions.userId, id), isNull(userSessions.revokedAt)));
    await tx.delete(follows).where(or(eq(follows.followerId, id), eq(follows.followedId, id)));
    await tx.delete(blocks).where(or(eq(blocks.blockerId, id), eq(blocks.blockedId, id)));
    await tx.delete(profileLikes).where(or(eq(profileLikes.likerId, id), eq(profileLikes.likedId, id)));
    await tx.delete(profileVisits).where(or(eq(profileVisits.visitorId, id), eq(profileVisits.visitedId, id)));
    await tx.delete(pushTokens).where(eq(pushTokens.userId, id));
    await tx.delete(postLikes).where(eq(postLikes.userId, id));
    await tx.delete(postComments).where(eq(postComments.userId, id));
    await tx.delete(posts).where(eq(posts.userId, id)); // their likes and comments go with them (cascade)
    await tx.delete(dmReads).where(or(eq(dmReads.userId, id), eq(dmReads.peerId, id)));
    await tx.delete(directMessages).where(or(eq(directMessages.senderId, id), eq(directMessages.recipientId, id)));
    await tx.delete(familyMembers).where(eq(familyMembers.userId, id));
    await tx.delete(payoutDetails).where(eq(payoutDetails.userId, id));
    await tx.update(cpPairs).set({ endedAt: new Date(), endedBy: id }).where(and(or(eq(cpPairs.userA, id), eq(cpPairs.userB, id)), isNull(cpPairs.endedAt)));
  });
  // shortcut: uploaded photo files stay on disk unreferenced; add a sweep if storage matters.
  io.in(userChannel(id)).disconnectSockets(true);
  return c.json({ ok: true });
});
account.get("/me/svip", async (c) => c.json(await svipStatus(c.get("user").id)));
account.get("/profile-options", (c) => c.json({ interests: INTERESTS, maxInterests: MAX_INTERESTS, maxPinnedBadges: MAX_PINNED_BADGES, minAge: MIN_AGE, maxCovers: MAX_COVERS }));

// Profile picture and cover photos: JPEG/PNG uploads (multipart "file"), stored like post photos.
// `gif`: "allow" accepts an animated GIF; "svip" refuses it with the SVIP perk message (profile picture below that tier); "no" = JPEG/PNG only.
const uploadedImage = async (c: { req: { formData: () => Promise<FormData> } }, gif: "allow" | "svip" | "no" = "no") => {
  const file = (await c.req.formData().catch(() => null))?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  const isGif = mediaExt(new Uint8Array(await file.slice(0, 16).arrayBuffer())) === "gif";
  if (isGif && gif === "svip") throw new AppError("SVIP_REQUIRED", 403, `Animated profile pictures are an SVIP${SVIP_PERKS.gifAvatar} perk`);
  return `/v1/uploads/${(await store(file, gif === "allow" ? ["image", "gif"] : ["image"])).name}`;
};
const setMe = async (id: string, patch: Partial<typeof users.$inferInsert>) =>
  publicUser((await db.update(users).set({ ...patch, updatedAt: new Date() }).where(eq(users.id, id)).returning())[0]!);

account.post("/me/avatar", async (c) => {
  const me = c.get("user");
  const gif = (await svipOf(me.id)) >= SVIP_PERKS.gifAvatar ? "allow" : "svip";
  return c.json(await setMe(me.id, { avatarUrl: await uploadedImage(c, gif) }));
});
account.delete("/me/avatar", async (c) => c.json(await setMe(c.get("user").id, { avatarUrl: null })));

// Adds a cover photo at the end (max MAX_COVERS).
account.post("/me/covers", async (c) => {
  const me = c.get("user");
  rateLimit(`cover:${me.id}`, 20, 3600_000);
  if (me.coverUrls.length >= MAX_COVERS) throw new AppError("COVERS_FULL", 409, `You can have up to ${MAX_COVERS} cover photos`);
  const url = await uploadedImage(c);
  // Appended in SQL so two uploads at once both land (and the cap still holds).
  const [u] = await db
    .update(users)
    .set({ coverUrls: sql`array_append(${users.coverUrls}, ${url})`, updatedAt: new Date() })
    .where(and(eq(users.id, me.id), sql`cardinality(${users.coverUrls}) < ${MAX_COVERS}`))
    .returning();
  if (!u) throw new AppError("COVERS_FULL", 409, `You can have up to ${MAX_COVERS} cover photos`);
  return c.json(publicUser(u));
});
// Reorder or remove cover photos: send the ones to keep, in order (only your existing photos).
account.put("/me/covers", async (c) => {
  const { coverUrls } = await json(c, z.object({ coverUrls: z.array(z.string().max(200)).max(MAX_COVERS) }));
  const me = c.get("user");
  const keep = [...new Set(coverUrls)];
  if (keep.some((u) => !me.coverUrls.includes(u))) throw new AppError("COVER_NOT_FOUND", 400, "Unknown cover photo");
  return c.json(await setMe(me.id, { coverUrls: keep }));
});

// Badge wall: which of your badges show at the top of your profile, in order.
account.put("/me/pinned-badges", async (c) => {
  const { badgeIds } = await json(c, z.object({ badgeIds: z.array(z.string().max(64)).max(MAX_PINNED_BADGES) }));
  const me = c.get("user").id;
  const owned = new Set((await activeBadges(me)).map((b) => b.id));
  const pinned = [...new Set(badgeIds)];
  if (pinned.some((id) => !owned.has(id))) throw new AppError("BADGE_NOT_OWNED", 400, "You can only pin badges you have");
  await db.update(users).set({ pinnedBadges: pinned, updatedAt: new Date() }).where(eq(users.id, me));
  return c.json({ pinnedBadges: pinned });
});

// Medals you took off: they stop showing on your profile and in room chat (you still own them).
account.put("/me/hidden-medals", async (c) => {
  const { badgeIds } = await json(c, z.object({ badgeIds: z.array(z.string().max(64)).max(200) }));
  const me = c.get("user").id;
  const medals = new Set((await activeBadges(me)).filter((b) => b.kind === "MEDAL").map((b) => b.id));
  const hidden = [...new Set(badgeIds)];
  if (hidden.some((id) => !medals.has(id))) throw new AppError("MEDAL_NOT_OWNED", 400, "You can only take off medals you have");
  await db.update(users).set({ hiddenMedals: hidden, updatedAt: new Date() }).where(eq(users.id, me));
  return c.json({ hiddenMedals: hidden });
});

// My invite code, the rewards, and the friends who joined with it.
account.get("/me/referrals", async (c) => c.json(await referrals.mine(c.get("user"))));

account.patch("/me/profile", async (c) => {
  const b = await json(
    c,
    z.object({
      displayName: z
        .string()
        .max(200)
        .transform(normalizeName)
        .superRefine((n, ctx) => {
          const e = nameError(n);
          if (e) ctx.addIssue({ code: "custom", message: e });
        })
        .optional(),
      bio: z.string().max(160).nullable().optional(),
      gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(), // required in the app; once set it can be changed, not cleared
      birthday: z.iso
        .date()
        .refine((d) => ageOn(d) >= MIN_AGE && ageOn(d) <= 100, `You must be at least ${MIN_AGE}`)
        .nullable()
        .optional(),
      hometown: z.string().trim().max(40).nullable().optional(),
      country: z.string().regex(/^[A-Z]{2}$/).optional(), // chosen once; staff can change it later
      interests: z.array(z.enum(INTERESTS)).max(MAX_INTERESTS).optional(),
      inviteCode: z.string().trim().max(20).optional(), // only when finishing the profile for the first time
    }),
  );
  const { inviteCode, country, ...fields } = b;
  const me = c.get("user");
  // A friend's invite code, checked before saving so a wrong one can be fixed (services/referrals.ts).
  const firstFinish = !me.displayName || !me.gender;
  const inviter = inviteCode && firstFinish ? await referrals.inviterFor(me, inviteCode, c.req.header("X-Device-Id")) : null;
  if (b.hometown === "") fields.hometown = null;
  if (fields.interests) fields.interests = [...new Set(fields.interests)];
  await assertClean(c.get("user"), "NAME", b.displayName);
  await assertClean(c.get("user"), "BIO", b.bio);
  // Staff may use these words; everyone else is stopped from posing as staff.
  if (!c.get("user").staffRole) {
    if (b.displayName && reservedName(b.displayName)) throw new AppError("RESERVED_NAME", 400, "That name is reserved for official VoyaLive staff");
    if (b.bio && impersonatingBio(b.bio)) throw new AppError("IMPERSONATION", 400, "Your bio can't claim to be official VoyaLive staff");
  }
  try {
    const u = await db.transaction(async (tx) => {
      if (country) {
        const [now] = await tx.select({ country: users.country, name: users.displayName, publicId: users.publicId }).from(users).where(eq(users.id, me.id)).for("update");
        if (now!.country && now!.country !== country) throw new AppError("COUNTRY_SET", 409, "Your country is already set. Contact support to change it");
        if (!now!.country) {
          await setCountry(tx, me.id, country);
          // A brand-new account gets an ID from its country's range; people already known by their ID keep it.
          if (!now!.name && now!.publicId > 9999 && country !== HOME_COUNTRY) await tx.update(users).set({ publicId: await nextPublicId(tx, country) }).where(eq(users.id, me.id));
        }
      }
      const [u] = await tx.update(users).set({ ...fields, updatedAt: new Date() }).where(eq(users.id, me.id)).returning();
      if (firstFinish && u!.displayName && u!.gender) {
        if (inviter) await referrals.claim(tx, u!, inviter, c.req.header("X-Device-Id"));
        else await referrals.claimJoinBonus(tx, u!, c.req.header("X-Device-Id"));
      }
      return u!;
    });
    return c.json(publicUser(u));
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError("DISPLAY_NAME_TAKEN", 409);
    throw e;
  }
});

const target = async (c: { req: { param: (k: "userId") => string } }, selfId: string) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  if (id === selfId) throw new AppError("CANNOT_TARGET_SELF", 400);
  return id;
};
const fkGuard = (e: unknown) => {
  if (pgCode(e) === "23503") throw new AppError("USER_NOT_FOUND", 404);
  throw e;
};

// Equipped decorations with their artwork, for rendering a profile.
async function decorationsOf(u: typeof users.$inferSelect) {
  const ids = [u.avatarFrameId, u.cardDecorId, u.chatBubbleId].filter((x): x is string => !!x);
  const rows = ids.length
    ? await db
        .select({ id: cosmetics.id, name: cosmetics.name, svg: cosmetics.svg, svga: cosmetics.svga, style: cosmetics.style, enabled: cosmetics.enabled })
        .from(cosmetics)
        .where(inArray(cosmetics.id, ids))
    : [];
  const svip = await svipOf(u.id);
  const mins = await cosmeticMinSvip();
  // SVIP items show only while the owner still has the tier.
  const pick = (id: string | null) => {
    const r = rows.find((x) => x.id === wearable(id, svip, mins) && x.enabled);
    return r ? { id: r.id, name: r.name, svg: r.svg, svga: r.svga, style: r.style } : null;
  };
  return { avatarFrame: pick(u.avatarFrameId), cardDecor: pick(u.cardDecorId), chatBubble: pick(u.chatBubbleId) };
}

account.use("/badges", requireAuth);
account.get("/badges", async (c) => c.json(await badgeCatalog()));
account.use("/cosmetics", requireAuth);
account.get("/cosmetics", async (c) =>
  c.json(
    await db
      .select({ id: cosmetics.id, kind: cosmetics.kind, name: cosmetics.name, svg: cosmetics.svg, svga: cosmetics.svga, style: cosmetics.style, minSvip: cosmetics.minSvip, exclusive: cosmetics.exclusive })
      .from(cosmetics)
      .where(and(eq(cosmetics.enabled, true), lte(cosmetics.minSvip, TOP_TIER), ne(cosmetics.kind, "ROOM_BACKGROUND"))) // backgrounds: room settings
      .orderBy(asc(cosmetics.kind), asc(cosmetics.sortOrder)),
  ),
);

// Equip or remove (null) your frame / card decoration / bubble / entry effect. Every enabled item is free; SVIP items
// need the tier; prize items (exclusive) need owning one (or, for SVIP items, the tier). Profile cards are never free:
// only SVIP cards (with the tier) or owned ones (event prizes, staff grants).
account.patch("/me/cosmetics", async (c) => {
  const slot = z.string().max(64).nullable().optional();
  const b = await json(c, z.object({ avatarFrameId: slot, cardDecorId: slot, chatBubbleId: slot, entryEffectId: slot, seatSkinId: slot }));
  const me = c.get("user").id;
  let svip: number | undefined;
  const check = async (id: string | null | undefined, kind: "AVATAR_FRAME" | "CARD_DECOR" | "CHAT_BUBBLE" | "ENTRY_EFFECT" | "SEAT_SKIN") => {
    if (!id) return;
    const [row] = await db.select().from(cosmetics).where(and(eq(cosmetics.id, id), eq(cosmetics.enabled, true)));
    if (row?.kind !== kind) throw new AppError("COSMETIC_NOT_FOUND", 404);
    if (await ownsCosmetic(me, id)) return;
    if (row.exclusive || kind === "ENTRY_EFFECT" || kind === "SEAT_SKIN") throw new AppError("NOT_OWNED", 403, "You don't own this item");
    if (kind === "CARD_DECOR" && row.minSvip === 0) throw new AppError("NOT_OWNED", 403, "Profile cards come with SVIP or as event rewards");
    if (row.minSvip > (svip ??= await svipOf(me))) throw new AppError("SVIP_REQUIRED", 403, `Needs SVIP${row.minSvip}`);
  };
  await check(b.avatarFrameId, "AVATAR_FRAME");
  await check(b.cardDecorId, "CARD_DECOR");
  await check(b.chatBubbleId, "CHAT_BUBBLE");
  await check(b.entryEffectId, "ENTRY_EFFECT");
  await check(b.seatSkinId, "SEAT_SKIN");
  const [u] = await db.update(users).set({ ...b, updatedAt: new Date() }).where(eq(users.id, c.get("user").id)).returning();
  if (b.seatSkinId !== undefined) await refreshOwnerRooms(me).catch(() => {});
  return c.json({ ...publicUser(u!), ...(await decorationsOf(u!)) });
});

// Style and privacy switches: hide my Special ID from others; show my SVIP seat medal or not; let others see my
// followers/following and my online/last-seen status.
account.patch("/me/style", async (c) => {
  const b = await json(
    c,
    z.object({ hideSpecialId: z.boolean().optional(), specialIdStyle: z.enum(SPECIAL_ID_STYLES).optional(), showSeatMedal: z.boolean().optional(), showEntrance: z.boolean().optional(), showFullEntrance: z.boolean().optional(), entryTier: z.number().int().min(1).max(TOP_TIER).nullable().optional(), seatMedalTier: z.number().int().min(1).max(TOP_TIER).nullable().optional(), fullEntryTier: z.number().int().min(1).max(TOP_TIER).nullable().optional(), showFollows: z.boolean().optional(), showLastSeen: z.boolean().optional(), noScreenshots: z.boolean().optional(), dmFriendsOnly: z.boolean().optional(), hideRank: z.boolean().optional(), hideIdentity: z.boolean().optional() }),
  );
  // Any tier's entrance up to your own SVIP tier.
  if (Math.max(b.entryTier ?? 0, b.fullEntryTier ?? 0, b.seatMedalTier ?? 0) > (await svipOf(c.get("user").id)))
    throw new AppError("SVIP_REQUIRED", 403, "You can wear entrances up to your own SVIP tier");
  if (b.specialIdStyle) {
    const [me] = await db.select({ specialId: users.specialId }).from(users).where(eq(users.id, c.get("user").id));
    if (!me?.specialId) throw new AppError("SPECIAL_ID_REQUIRED", 403, "Get a Special ID first to pick its design");
  }
  // Hiding something is an SVIP perk, each from its own tier; showing it again is always allowed.
  for (const [hiding, key, what] of [
    [b.showLastSeen === false, "hideLastSeen", "Hiding your last seen"],
    [b.showFollows === false, "hideFollows", "Hiding your followers and following"],
    [b.hideRank, "hideRank", "Hiding on leaderboards"],
    [b.dmFriendsOnly, "dmFriendsOnly", "Friends-only messages"],
    [b.hideIdentity, "hideIdentity", "Hide my identity"],
  ] as const)
    if (hiding && (await svipOf(c.get("user").id)) < SVIP_PERKS[key]) throw new AppError("SVIP_REQUIRED", 403, `${what} is an SVIP${SVIP_PERKS[key]} perk`);
  const [u] = await db.update(users).set({ ...b, updatedAt: new Date() }).where(eq(users.id, c.get("user").id)).returning();
  if (b.hideIdentity !== undefined) await refreshHiddenIdentities(); // takes effect everywhere at once
  return c.json({ hideSpecialId: u!.hideSpecialId, specialIdStyle: u!.specialIdStyle, showSeatMedal: u!.showSeatMedal, showEntrance: u!.showEntrance, showFullEntrance: u!.showFullEntrance, entryTier: u!.entryTier, fullEntryTier: u!.fullEntryTier, seatMedalTier: u!.seatMedalTier, showFollows: u!.showFollows, showLastSeen: u!.showLastSeen, noScreenshots: u!.noScreenshots, dmFriendsOnly: u!.dmFriendsOnly, hideRank: u!.hideRank, hideIdentity: u!.hideIdentity });
});

// My items: frames, profile cards, bubbles and entry effects I own (won, given, or bought) (with when each ends), what I'm wearing, and Special ID
// vouchers waiting to be used.
account.get("/me/items", async (c) => {
  const u = c.get("user");
  return c.json({
    items: await ownedCosmetics(u.id),
    equipped: { avatarFrameId: u.avatarFrameId, cardDecorId: u.cardDecorId, chatBubbleId: u.chatBubbleId, entryEffectId: u.entryEffectId, seatSkinId: u.seatSkinId },
    vouchers: await openVouchers(u.id),
    specialId: u.specialId,
    specialIdExpiresAt: u.specialIdExpiresAt,
  });
});
account.post("/me/vouchers/:id/claim", async (c) => {
  const b = await json(c, z.object({ specialId: z.string().max(20) }));
  return c.json(await claimSpecialId(c.get("user").id, schemas.uuid.parse(c.req.param("id")), b.specialId));
});

// Find people by their 9-digit ID (3 digits for official staff IDs) or their special ID, and open rooms by their number, letters in any case (registered before /users/:userId).
account.get("/users/search", async (c) => {
  const q = z.object({ q: z.string().trim().regex(/^[A-Za-z0-9]{3,10}$/, "Enter an ID") }).parse(c.req.query()).q;
  rateLimit(`search:${c.get("user").id}`, 30, 60_000);
  const rows = await db
    .select({ ...userSummary, publicId: users.publicId, specialId: shownSpecialId })
    .from(users)
    .where(
      and(
        or(/^(\d{3,4}|\d{9})$/.test(q) ? eq(users.publicId, Number(q)) : undefined, eq(users.specialId, q.toUpperCase())),
        or(isNull(users.phone), ne(users.phone, SYSTEM_PHONE)), // the system account can't be found
        notHidden(c.get("user").id),
      ),
    );
  return c.json({ users: rows, rooms: /^\d{6,9}$/.test(q) ? await findRoomByNumber(Number(q)) : [] });
});

// Hide my identity: nobody else can open a hidden person's profile or its lists (VoyaLive staff still can).
// Following, blocking and reporting them still work.
const closedProfile = async (c: Context<Env>, next: Next) => {
  const id = c.req.param("userId") ?? "";
  if (c.req.method === "GET" && isHiddenIdentity(id) && id !== c.get("user").id && !c.get("user").staffRole)
    throw new AppError("IDENTITY_HIDDEN", 403, "This user keeps their identity hidden");
  await next();
};
account.get("/users/:userId", closedProfile);
account.get("/users/:userId/*", closedProfile);

account.get("/users/:userId", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const me = c.get("user").id;
  const [u] = await db.select().from(users).where(eq(users.id, id));
  if (!u) throw new AppError("USER_NOT_FOUND", 404);
  if (u.phone === SYSTEM_PHONE) throw new AppError("SYSTEM_ACCOUNT", 403, "This is an official VoyaLive account");
  // Only the profile page asks with ?visit=1 (DMs, room cards and refreshes load profiles too and aren't visits).
  // One row per visitor, bumped each time; SVIP4+ visit invisibly.
  if (c.req.query("visit") === "1" && id !== me && (await svipOf(me)) < SVIP_PERKS.invisibleVisits)
    await db
      .insert(profileVisits)
      .values({ visitorId: me, visitedId: id })
      .onConflictDoUpdate({ target: [profileVisits.visitorId, profileVisits.visitedId], set: { visits: sql`${profileVisits.visits} + 1`, lastVisitedAt: new Date() } });
  return c.json(await profileOf(u, me));
});

// Profiles of several people at once (a room prefetches everyone so cards open instantly). Not a visit.
// shortcut: ~10 queries per person, capped at 50 ids; switch to grouped queries if rooms get big.
account.post("/users/cards", async (c) => {
  const { ids } = await json(c, z.object({ ids: z.array(schemas.uuid).min(1).max(50) }));
  const me = c.get("user").id;
  rateLimit(`cards:${me}`, 30, 60_000);
  const rows = await db.select().from(users).where(inArray(users.id, [...new Set(ids)]));
  return c.json({ profiles: await Promise.all(rows.map((u) => profileOf(u, me))) });
});

async function profileOf(u: typeof users.$inferSelect, me: string) {
  const id = u.id;
  const isMe = id === me;
  const svip = await svipOf(id);
  const [[followers], [following], [mine], [theirs], [postCount], [likeCount], [liked], [visitorCount], [friendCount], [blockedCount]] = await Promise.all([
    db.select({ n: count() }).from(follows).where(eq(follows.followedId, id)),
    db.select({ n: count() }).from(follows).where(eq(follows.followerId, id)),
    db.select({ n: count() }).from(follows).where(and(eq(follows.followerId, me), eq(follows.followedId, id))),
    db.select({ n: count() }).from(follows).where(and(eq(follows.followerId, id), eq(follows.followedId, me))),
    db.select({ n: count() }).from(posts).where(eq(posts.userId, id)),
    db.select({ n: count() }).from(profileLikes).where(eq(profileLikes.likedId, id)),
    db.select({ n: count() }).from(profileLikes).where(and(eq(profileLikes.likerId, me), eq(profileLikes.likedId, id))),
    db.select({ n: count() }).from(profileVisits).where(eq(profileVisits.visitedId, id)),
    // Friends = mutual follows.
    db
      .execute<{ n: number }>(sql`select count(*)::int as n from ${follows} a join ${follows} b on b.follower_id = a.followed_id and b.followed_id = a.follower_id where a.follower_id = ${id}`)
      .then((r) => r.rows),
    db.select({ n: count() }).from(blocks).where(and(eq(blocks.blockerId, me), eq(blocks.blockedId, id))),
  ]);
  return {
    ...publicUser(u),
    system: u.phone === SYSTEM_PHONE, // the Recharge Notification account: not visitable, shown verified
    specialId: u.hideSpecialId && id !== me ? null : u.specialId, // hidden from others if they chose so
    ...(id === me && { hideSpecialId: u.hideSpecialId, showSeatMedal: u.showSeatMedal, showEntrance: u.showEntrance, showFullEntrance: u.showFullEntrance, entryTier: u.entryTier, fullEntryTier: u.fullEntryTier, seatMedalTier: u.seatMedalTier, showFollows: u.showFollows, showLastSeen: u.showLastSeen, hideRank: u.hideRank, hideIdentity: u.hideIdentity }),
    noScreenshots: u.noScreenshots, // the app blocks screenshots of their profile for everyone else
    dmFriendsOnly: u.dmFriendsOnly && svip >= SVIP_PERKS.dmFriendsOnly, // only friends can message them (the app hides Message otherwise)
    followsHidden: id !== me && !u.showFollows && svip >= SVIP_PERKS.hideFollows, // their lists are private (counts still show)
    avatarUrl: visibleAvatar(u.avatarUrl, svip), // a GIF only while they have the SVIP perk
    followers: followers!.n,
    following: following!.n,
    friends: friendCount!.n,
    posts: postCount!.n,
    likes: likeCount!.n,
    likedByMe: liked!.n > 0,
    isFollowing: mine!.n > 0,
    followsMe: theirs!.n > 0, // drives "Follow back"
    blockedByMe: blockedCount!.n > 0,
    ...(await decorationsOf(u)),
    ...(await badgesWithWall(u)),
    svip,
    inRoom: await currentRoom(u.id), // the live room they're in right now, so visitors can join them
    ownRoom: await ownRoom(u.id), // their own room, open or not, so visitors can enter it from the profile
    adminRooms: await adminRooms(u.id), // rooms they're an admin in (profile > Rooms)
    online: (isMe || u.showLastSeen || svip < SVIP_PERKS.hideLastSeen) && isOnline(u.id), // app open right now (hidden if they chose so, while SVIP1+)
    lastSeenAt: isMe || u.showLastSeen || svip < SVIP_PERKS.hideLastSeen ? u.lastSeenAt : null, // when they were last around (shown when not online)
    week: await weeklyGiftStats(u.id), // gift contribution / charisma since Monday
    relationships: await relationshipsOf(u.id), // active CPs (Love, Best friends, Siblings)
    family: (await myFamily(u.id)).family, // { familyId, name, role } or null
    isMe,
    visitors: isMe ? visitorCount!.n : undefined, // private: only the owner sees visitor numbers
  };
}

// People lists, newest first. Cursor = the last row's timestamp (ISO). isFollowing = do I follow them; followsMe = do
// they follow me (both = friends).
// Someone who keeps their lists private: only they can open them.
async function assertFollowsVisible(id: string, me: string) {
  if (id === me) return;
  const [u] = await db.select({ showFollows: users.showFollows, svip: svipSql }).from(users).where(eq(users.id, id));
  if (u && !u.showFollows && u.svip >= SVIP_PERKS.hideFollows) throw new AppError("FOLLOWS_HIDDEN", 403, "They keep their followers and following private");
}
const pageQuery = z.object({ cursor: z.iso.datetime().optional(), limit: z.coerce.number().int().min(1).max(50).default(30) });
const iFollow = (me: string) => sql<boolean>`exists(select 1 from ${follows} f2 where f2.follower_id = ${me} and f2.followed_id = ${users.id})`;
const followsMe = (me: string) => sql<boolean>`exists(select 1 from ${follows} f3 where f3.follower_id = ${users.id} and f3.followed_id = ${me})`;
// Hide my identity: hidden people are left out of every people list and search (you still find yourself).
const notHidden = (me: string) => {
  const ids = [...hiddenIdentities.keys()].filter((id) => id !== me);
  return ids.length ? notInArray(users.id, ids) : undefined;
};
const personCols = (me: string) => ({ ...userSummary, publicId: users.publicId, specialId: shownSpecialId, isFollowing: iFollow(me), followsMe: followsMe(me) });
const page = <T extends { at: Date }>(rows: T[], limit: number) => ({
  people: rows.slice(0, limit),
  nextCursor: rows.length > limit ? rows[limit - 1]!.at.toISOString() : null,
});

// A person's light-up wall: per gift, who lit it up last. Senders who hide their rank (SVIP) show as hidden.
account.get("/users/:userId/lightups", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  return c.json({ lightups: await maskHidden(await lightupsOf(id), c.get("user").id) });
});

// One Gift Wall gift: everyone who sent it to this person, ranked. Hidden (SVIP) senders stay hidden.
account.get("/users/:userId/lightups/:giftId", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const giftId = z.string().min(1).max(100).parse(c.req.param("giftId"));
  return c.json({ senders: await maskHidden(await giftSenders(id, giftId), c.get("user").id) });
});

// Who made up a profile's weekly charisma (gifts received) or contribution (gifts sent), top 50, from Monday (India time).
account.get("/users/:userId/gifts/week", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const { side } = z.object({ side: z.enum(["received", "sent"]) }).parse(c.req.query());
  return c.json({ people: await maskHidden(await weeklyGiftPeople(id, side), c.get("user").id) });
});

account.get("/users/:userId/followers", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const q = pageQuery.parse(c.req.query());
  await assertFollowsVisible(id, c.get("user").id);
  const rows = await db
    .select({ ...personCols(c.get("user").id), at: follows.createdAt })
    .from(follows)
    .innerJoin(users, eq(users.id, follows.followerId))
    .where(and(notHidden(c.get("user").id), eq(follows.followedId, id), q.cursor ? lt(follows.createdAt, new Date(q.cursor)) : undefined))
    .orderBy(desc(follows.createdAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

account.get("/users/:userId/following", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const q = pageQuery.parse(c.req.query());
  await assertFollowsVisible(id, c.get("user").id);
  const rows = await db
    .select({ ...personCols(c.get("user").id), at: follows.createdAt })
    .from(follows)
    .innerJoin(users, eq(users.id, follows.followedId))
    .where(and(notHidden(c.get("user").id), eq(follows.followerId, id), q.cursor ? lt(follows.createdAt, new Date(q.cursor)) : undefined))
    .orderBy(desc(follows.createdAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

// Their friends: people they follow who follow them back. at = when they followed them.
account.get("/users/:userId/friends", async (c) => {
  const id = schemas.uuid.parse(c.req.param("userId"));
  const q = pageQuery.parse(c.req.query());
  await assertFollowsVisible(id, c.get("user").id);
  const rows = await db
    .select({ ...personCols(c.get("user").id), at: follows.createdAt })
    .from(follows)
    .innerJoin(users, eq(users.id, follows.followedId))
    .where(
      and(
        eq(follows.followerId, id),
        notHidden(c.get("user").id),
        sql`exists(select 1 from ${follows} back where back.follower_id = ${follows.followedId} and back.followed_id = ${id})`,
        q.cursor ? lt(follows.createdAt, new Date(q.cursor)) : undefined,
      ),
    )
    .orderBy(desc(follows.createdAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

// Only your own visitors: most recent visit first, with how many times they came.
// Online now / last seen, and who they are now, for a list of people (inbox rows, chat header).
account.post("/users/presence", async (c) => {
  const { ids } = await json(c, z.object({ ids: z.array(schemas.uuid).min(1).max(100) }));
  const me = c.get("user").id;
  const rows = await db
    .select({ user: userSummary, lastSeenAt: users.lastSeenAt, show: sql<boolean>`(${users.showLastSeen} or ${svipSql} < ${SVIP_PERKS.hideLastSeen})` })
    .from(users)
    .where(inArray(users.id, [...new Set(ids)]));
  // Someone who hides it shows neither (to others). `user`: their name, level, SVIP… as of now, so a saved chat's copy
  // can be brought up to date.
  return c.json({
    presence: rows.map(({ show, user, lastSeenAt }) =>
      show || user.userId === me ? { userId: user.userId, lastSeenAt, online: isOnline(user.userId), user } : { userId: user.userId, lastSeenAt: null, online: false, user },
    ),
  });
});

// My friends (we follow each other), for inviting them to a room.
account.get("/me/friends", async (c) => {
  const me = c.get("user").id;
  const friends = await db
    .select({ ...userSummary, show: sql<boolean>`(${users.showLastSeen} or ${svipSql} < ${SVIP_PERKS.hideLastSeen})` })
    .from(users)
    .where(
      and(
        sql`${users.id} in (select a.followed_id from ${follows} a join ${follows} b on b.follower_id = a.followed_id and b.followed_id = a.follower_id where a.follower_id = ${me})`,
        notHidden(me),
      ),
    )
    .orderBy(asc(users.displayName))
    .limit(500);
  // Online first (they can get an invite banner right now), then by name.
  return c.json({ friends: friends.map(({ show, ...f }) => ({ ...f, online: show && isOnline(f.userId) })).sort((a, b) => Number(b.online) - Number(a.online)) });
});

// Who liked my profile, newest first, with when. Only the owner sees it.
account.get("/me/likes", async (c) => {
  const me = c.get("user").id;
  const q = pageQuery.parse(c.req.query());
  const rows = await db
    .select({ ...personCols(me), at: profileLikes.createdAt })
    .from(profileLikes)
    .innerJoin(users, eq(users.id, profileLikes.likerId))
    .where(and(eq(profileLikes.likedId, me), notHidden(me), q.cursor ? lt(profileLikes.createdAt, new Date(q.cursor)) : undefined))
    .orderBy(desc(profileLikes.createdAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

// This phone's Firebase push token (services/push.ts); sent at every app start, removed on sign-out.
const pushToken = z.object({ token: z.string().min(20).max(4096) });
account.post("/me/push-token", async (c) => {
  await saveToken(c.get("user").id, (await json(c, pushToken)).token);
  return c.json({ ok: true });
});
account.delete("/me/push-token", async (c) => {
  await dropToken((await json(c, pushToken)).token);
  return c.json({ ok: true });
});

account.get("/me/visitors", async (c) => {
  const me = c.get("user").id;
  const q = pageQuery.parse(c.req.query());
  const rows = await db
    .select({ ...personCols(me), at: profileVisits.lastVisitedAt, visits: profileVisits.visits })
    .from(profileVisits)
    .innerJoin(users, eq(users.id, profileVisits.visitorId))
    .where(and(eq(profileVisits.visitedId, me), notHidden(me), q.cursor ? lt(profileVisits.lastVisitedAt, new Date(q.cursor)) : undefined))
    .orderBy(desc(profileVisits.lastVisitedAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

account.post("/users/:userId/follow", async (c) => {
  const user = c.get("user");
  const followedId = await target(c, user.id);
  const [t] = await db.select({ phone: users.phone }).from(users).where(eq(users.id, followedId));
  if (t?.phone === SYSTEM_PHONE) throw new AppError("SYSTEM_ACCOUNT", 403, "You can't follow this account");
  // No following across a block, either way.
  const [block] = await db
    .select({ blockerId: blocks.blockerId })
    .from(blocks)
    .where(or(and(eq(blocks.blockerId, user.id), eq(blocks.blockedId, followedId)), and(eq(blocks.blockerId, followedId), eq(blocks.blockedId, user.id))));
  if (block) throw new AppError("BLOCKED", 403, block.blockerId === user.id ? "You blocked them. Unblock to follow" : "You can't follow this person");
  const added = await db.insert(follows).values({ followerId: user.id, followedId }).onConflictDoNothing().returning().catch(fkGuard);
  if (added.length) {
    // Live heads-up to the person followed (only reaches them while they have the app connected).
    const [back] = await db
      .select({ n: count() })
      .from(follows)
      .where(and(eq(follows.followerId, followedId), eq(follows.followedId, user.id)));
    io.to(userChannel(followedId)).emit("user:followed", {
      user: { userId: user.id, displayName: user.displayName, avatarUrl: user.avatarUrl },
      youFollowThem: back!.n > 0,
    });
    sendPush([followedId], { kind: "follow", tag: `follow:${user.id}`, title: "New follower", body: `${user.displayName ?? "Someone"} started following you${back!.n > 0 ? ". You're friends now" : ""}` });
  }
  return c.json({ following: true });
});

// Like someone's profile (heart on the profile page). Idempotent both ways; returns the new count.
const likesOf = async (id: string) => (await db.select({ n: count() }).from(profileLikes).where(eq(profileLikes.likedId, id)))[0]!.n;
account.post("/users/:userId/like", async (c) => {
  const user = c.get("user");
  const me = user.id;
  const likedId = await target(c, me);
  rateLimit(`profileLike:${me}`, 30, 60_000);
  const added = await db.insert(profileLikes).values({ likerId: me, likedId }).onConflictDoNothing().returning().catch(fkGuard);
  if (added.length) await tellLiked(user, likedId).catch(() => {}); // a heads-up never fails the like
  return c.json({ likes: await likesOf(likedId), likedByMe: true });
});

// A new like lands in the liked person's inbox as a message from the liker (so it shows, counts as unread and
// notifies like any message). Not across a block, and at most once a day per pair, so unlike/like can't spam.
const LIKED_BODY = "❤️ liked your profile";
async function tellLiked(user: { id: string; displayName: string | null; avatarUrl: string | null }, likedId: string) {
  const [blocked] = await db
    .select({ a: blocks.blockerId })
    .from(blocks)
    .where(or(and(eq(blocks.blockerId, user.id), eq(blocks.blockedId, likedId)), and(eq(blocks.blockerId, likedId), eq(blocks.blockedId, user.id))));
  if (blocked) return;
  // Once a day per pair. shortcut: kept in memory (messages are deleted once delivered, so they can't be checked);
  // a server restart allows one more.
  try {
    rateLimit(`likeMsg:${user.id}:${likedId}`, 1, 86_400_000);
  } catch {
    return;
  }
  const [msg] = await db.insert(directMessages).values({ senderId: user.id, recipientId: likedId, body: LIKED_BODY }).returning();
  pushDm(msg!, user);
}
account.delete("/users/:userId/like", async (c) => {
  const me = c.get("user").id;
  const likedId = await target(c, me);
  await db.delete(profileLikes).where(and(eq(profileLikes.likerId, me), eq(profileLikes.likedId, likedId)));
  return c.json({ likes: await likesOf(likedId), likedByMe: false });
});

account.delete("/users/:userId/follow", async (c) => {
  const me = c.get("user").id;
  await db.delete(follows).where(and(eq(follows.followerId, me), eq(follows.followedId, await target(c, me))));
  return c.json({ following: false });
});

account.post("/users/:userId/block", async (c) => {
  const me = c.get("user").id;
  const them = await target(c, me);
  await db.insert(blocks).values({ blockerId: me, blockedId: them }).onConflictDoNothing().catch(fkGuard);
  // A block cuts every tie: follows both ways go, and any CP ends at once (onBlock).
  await db.delete(follows).where(or(and(eq(follows.followerId, me), eq(follows.followedId, them)), and(eq(follows.followerId, them), eq(follows.followedId, me))));
  await onBlock(me, them);
  await ejectBlocked(me, them); // out of my room right now, if they're in it
  return c.json({ blocked: true });
});

account.delete("/users/:userId/block", async (c) => {
  const me = c.get("user").id;
  await db.delete(blocks).where(and(eq(blocks.blockerId, me), eq(blocks.blockedId, await target(c, me))));
  return c.json({ blocked: false });
});

// People I blocked, newest first (Settings > Blocked users).
account.get("/me/blocks", async (c) => {
  const me = c.get("user").id;
  const q = pageQuery.parse(c.req.query());
  const rows = await db
    .select({ ...personCols(me), at: blocks.createdAt })
    .from(blocks)
    .innerJoin(users, eq(users.id, blocks.blockedId))
    .where(and(eq(blocks.blockerId, me), q.cursor ? lt(blocks.createdAt, new Date(q.cursor)) : undefined))
    .orderBy(desc(blocks.createdAt))
    .limit(q.limit + 1);
  return c.json(page(rows, q.limit));
});

account.post("/reports", async (c) => {
  const me = c.get("user").id;
  rateLimit(`report:${me}`, 10, 3600_000);
  const b = await json(
    c,
    z.object({
      targetType: z.enum(["USER", "ROOM", "MESSAGE", "PROFILE"]),
      targetId: z.string().min(1).max(64),
      reason: z.string().min(1).max(64),
      details: z.string().max(1000).optional(),
      // Reported inbox messages, from the reporter's phone (chats aren't kept on the server; only these are).
      evidence: z
        .array(z.object({ senderId: z.string().max(64), body: z.string().max(1000), imageUrl: z.string().max(300).nullish(), createdAt: z.string().max(40) }))
        .max(50)
        .optional(),
    }),
  );
  const [r] = await db.insert(reports).values({ reporterId: me, ...b }).returning({ id: reports.id });
  return c.json({ reportId: r!.id }, 201);
});

// The live room someone is in right now (null if none). Joining it still goes through the normal checks (kicked, ended…).
async function currentRoom(userId: string) {
  const [r] = await db
    .select({ roomId: rooms.id, title: rooms.title, coverUrl: rooms.coverUrl, listeners: rooms.listenerCount, privacy: rooms.privacy, kind: rooms.kind })
    .from(roomParticipants)
    .innerJoin(rooms, eq(rooms.id, roomParticipants.roomId))
    // Private rooms never show on profiles.
    .where(and(eq(roomParticipants.userId, userId), isNull(roomParticipants.leftAt), eq(rooms.status, "LIVE"), ne(rooms.privacy, "PRIVATE")))
    .limit(1);
  return r ?? null;
}

// The person's own (audio) room. Private rooms never show on profiles.
async function ownRoom(userId: string) {
  const [r] = await db
    .select({ roomId: rooms.id, title: rooms.title, coverUrl: rooms.coverUrl, listeners: rooms.listenerCount, privacy: rooms.privacy, kind: rooms.kind })
    .from(rooms)
    .where(and(eq(rooms.hostUserId, userId), eq(rooms.status, "LIVE"), eq(rooms.kind, "AUDIO"), ne(rooms.privacy, "PRIVATE")))
    .limit(1);
  return r ?? null;
}

// Rooms the person is an admin in; private ones never show on profiles.
function adminRooms(userId: string) {
  return db
    .select({ roomId: rooms.id, title: rooms.title, coverUrl: rooms.coverUrl, listeners: rooms.listenerCount, privacy: rooms.privacy, kind: rooms.kind })
    .from(roomAdmins)
    .innerJoin(rooms, eq(rooms.id, roomAdmins.roomId))
    .where(and(eq(roomAdmins.userId, userId), eq(rooms.status, "LIVE"), eq(rooms.kind, "AUDIO"), ne(rooms.privacy, "PRIVATE")))
    .orderBy(desc(rooms.listenerCount))
    .limit(50);
}

// All the person's current badges, plus the pinned ones still owned (expired ones fall off the wall).
async function badgesWithWall(u: typeof users.$inferSelect) {
  const badges = await activeBadges(u.id);
  const owned = new Set(badges.map((b) => b.id));
  return { badges, pinnedBadges: u.pinnedBadges.filter((id) => owned.has(id)), hiddenMedals: u.hiddenMedals.filter((id) => owned.has(id)) };
}
