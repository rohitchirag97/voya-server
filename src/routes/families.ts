import { Hono } from "hono";
import { z } from "zod";
import { json, requireAuth, schemas, type Env } from "../http";
import { AppError } from "../lib/errors";
import * as families from "../services/families";
import { db } from "../db";
import { familyLevels } from "../db/schema";
import { eq } from "drizzle-orm";
import { allLevels, familyLeaderboard, levelsWithLabels } from "../services/familyLevels";
import { fileType, listItems, saveItemFile } from "../services/items";
import { requirePerm } from "../services/roles";
import { rewardItem } from "./events";
import { store, storeAudio } from "./posts";
import { assertClean } from "../services/wordFilter";

export const familyRoutes = new Hono<Env>();
familyRoutes.use("/families", requireAuth);
familyRoutes.use("/families/*", requireAuth);

const id = (c: { req: { param: (k: "id") => string } }) => schemas.uuid.parse(c.req.param("id"));
const member = (c: { req: { param: (k: "userId") => string } }) => schemas.uuid.parse(c.req.param("userId"));

// My family (null if none) and the price to create one, so the app never hardcodes it.
familyRoutes.get("/families/me", async (c) => c.json(await families.myFamily(c.get("user").id)));

familyRoutes.get("/families", async (c) => {
  const { q } = z.object({ q: z.string().trim().max(20).optional() }).parse(c.req.query());
  return c.json({ families: await families.list(q || undefined) });
});

familyRoutes.post("/families", async (c) => {
  const b = await json(c, z.object({ name: z.string().trim().min(2, "At least 2 characters").max(20) }));
  await assertClean(c.get("user"), "FAMILY_NAME", b.name);
  return c.json(await families.create(c.get("user"), b.name), 201);
});

// Every family level step with its rewards (the app's level page), and this month's top families. Before /:id.
familyRoutes.get("/families/levels", async (c) => c.json(await levelsWithLabels()));
familyRoutes.get("/families/leaderboard", async (c) => c.json({ families: await familyLeaderboard() }));

familyRoutes.get("/families/:id", async (c) => c.json(await families.detail(c.get("user").id, id(c))));
familyRoutes.delete("/families/:id", async (c) => (await families.disband(c.get("user"), id(c)), c.json({ disbanded: true })));
familyRoutes.post("/families/:id/join", async (c) => c.json(await families.join(c.get("user"), id(c))));
familyRoutes.delete("/families/:id/join", async (c) => (await families.cancelRequest(c.get("user"), id(c)), c.json({ cancelled: true })));
familyRoutes.patch("/families/:id", async (c) => {
  const b = await json(c, z.object({ joinApproval: z.boolean().optional(), name: z.string().trim().min(2, "At least 2 characters").max(20).optional() }));
  if (b.name !== undefined) await assertClean(c.get("user"), "FAMILY_NAME", b.name);
  if (b.name !== undefined) await families.rename(c.get("user"), id(c), b.name);
  if (b.joinApproval !== undefined) await families.setJoinApproval(c.get("user"), id(c), b.joinApproval);
  return c.json({ name: b.name, joinApproval: b.joinApproval });
});
familyRoutes.post("/families/:id/requests/:userId", async (c) => {
  const b = await json(c, z.object({ accept: z.boolean() }));
  await families.answerRequest(c.get("user"), id(c), member(c), b.accept);
  return c.json({ accepted: b.accept });
});
familyRoutes.post("/families/:id/handover", async (c) => c.json(await families.handover(c.get("user"), id(c), (await json(c, z.object({ userId: schemas.uuid }))).userId)));
familyRoutes.get("/families/:id/messages", async (c) => c.json({ messages: await families.messages(c.get("user").id, id(c), Number(c.req.query("after")) || undefined) }));
familyRoutes.post("/families/:id/messages", async (c) => {
  const { body, mentions, all } = await json(c, z.object({ body: z.string().trim().min(1).max(300), mentions: z.array(schemas.uuid).max(20).default([]), all: z.boolean().default(false) }));
  await families.canPost(c.get("user"), id(c));
  await assertClean(c.get("user"), "FAMILY_CHAT", body);
  return c.json(await families.postMessage(c.get("user"), id(c), { body }, { mentions, all }));
});
// A photo or a voice message (M4A up to a minute, with its length), as in DMs.
familyRoutes.post("/families/:id/messages/image", async (c) => {
  const user = c.get("user");
  await families.canPost(user, id(c));
  const file = (await c.req.formData().catch(() => null))?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  const { name } = await store(file, ["image"]);
  return c.json(await families.postMessage(user, id(c), { body: "📷 Photo", imageUrl: `/v1/uploads/${name}` }));
});
familyRoutes.post("/families/:id/messages/voice", async (c) => {
  const user = c.get("user");
  await families.canPost(user, id(c));
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  const audioMs = z.coerce.number().int().min(300).max(65_000).parse(form?.get("durationMs"));
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Record a voice message");
  if (file.size > 3 * 1024 * 1024) throw new AppError("MEDIA_TOO_LARGE", 413, "Voice message is too long");
  return c.json(await families.postMessage(user, id(c), { body: "🎤 Voice message", audioUrl: `/v1/uploads/${await storeAudio(file)}`, audioMs }));
});
familyRoutes.post("/families/:id/leave", async (c) => (await families.leave(c.get("user"), id(c)), c.json({ left: true })));

// Family image: JPEG/PNG (multipart "file"), owner or admin. Checked before storing, so refused uploads leave no file.
familyRoutes.post("/families/:id/image", async (c) => {
  const familyId = id(c);
  await families.assertManager(c.get("user"), familyId);
  const file = (await c.req.formData().catch(() => null))?.get("file");
  if (!(file instanceof File)) throw new AppError("FILE_REQUIRED", 400, "Choose a photo");
  return c.json(await families.setImage(c.get("user"), familyId, `/v1/uploads/${(await store(file, ["image"])).name}`));
});

familyRoutes.post("/families/:id/invite", async (c) => {
  const b = await json(c, z.object({ userId: schemas.uuid }));
  return c.json(await families.invite(c.get("user"), id(c), b.userId));
});

familyRoutes.post("/families/:id/members/:userId/role", async (c) => {
  const b = await json(c, z.object({ role: z.enum(["CO_OWNER", "ADMIN", "MEMBER"]) }));
  await families.setRole(c.get("user"), id(c), member(c), b.role);
  return c.json({ role: b.role });
});
familyRoutes.delete("/families/:id/members/:userId", async (c) => (await families.kick(c.get("user"), id(c), member(c)), c.json({ removed: true })));

// ---------- admin panel > Family levels ----------
familyRoutes.use("/admin/family-levels", requireAuth, requirePerm("families.manage"));
familyRoutes.use("/admin/family-levels/*", requireAuth, requirePerm("families.manage"));
familyRoutes.get("/admin/family-levels", async (c) => c.json({ ...(await levelsWithLabels()), items: await listItems() }));

// One step (multipart): points needed, member and admin limits, member rewards (JSON), and optionally its badge art
// (an SVGA or picture; clearArt=true removes it). Points must stay in order: above the step before, below the next.
const levelFields = z.object({
  minPoints: z.coerce.number().int().min(0).max(1e13),
  maxMembers: z.coerce.number().int().min(1).max(families.FAMILY_MAX_MEMBERS),
  maxAdmins: z.coerce.number().int().min(0).max(100),
  maxCoOwners: z.coerce.number().int().min(0).max(20).optional(), // optional: panels from before co-owners don't send it
  rewards: z.string().max(5000).transform((v, ctx) => {
    try {
      return z.array(rewardItem).max(10).parse(JSON.parse(v || "[]"));
    } catch {
      ctx.addIssue({ code: "custom", message: "Check the rewards" });
      return z.NEVER;
    }
  }),
});
familyRoutes.patch("/admin/family-levels/:level{[0-9]+}", async (c) => {
  const level = Number(c.req.param("level"));
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AppError("VALIDATION_ERROR", 400, "Send the step as a form");
  const str = (k: string) => (typeof form.get(k) === "string" ? (form.get(k) as string) : undefined);
  const parsed = levelFields.safeParse({ minPoints: str("minPoints"), maxMembers: str("maxMembers"), maxAdmins: str("maxAdmins"), maxCoOwners: str("maxCoOwners"), rewards: str("rewards") ?? "[]" });
  if (!parsed.success) throw new AppError("VALIDATION_ERROR", 400, parsed.error.issues[0]?.message ?? "Check the step");
  const b = parsed.data;
  if (b.rewards.some((r) => r.type === "COINS")) throw new AppError("VALIDATION_ERROR", 400, "Coins can't be a member reward");
  const levels = await allLevels();
  const at = levels.findIndex((l) => l.level === level);
  if (at < 0) throw new AppError("NOT_FOUND", 404, "No such step");
  if (at === 0 && b.minPoints !== 0) throw new AppError("VALIDATION_ERROR", 400, "The first step always starts at 0 points");
  if (at > 0 && b.minPoints <= levels[at - 1]!.minPoints) throw new AppError("VALIDATION_ERROR", 400, `Needs more points than the step before (${levels[at - 1]!.minPoints.toLocaleString("en-IN")})`);
  if (levels[at + 1] && b.minPoints >= levels[at + 1]!.minPoints) throw new AppError("VALIDATION_ERROR", 400, `Needs fewer points than the next step (${levels[at + 1]!.minPoints.toLocaleString("en-IN")})`);
  const file = form.get("art");
  const art = file instanceof File && file.size ? await saveItemFile(file, (await fileType(file)) === "svga" ? "svga" : "image") : undefined;
  await db
    .update(familyLevels)
    .set({ ...b, ...(art ? { art } : str("clearArt") === "true" ? { art: null } : {}) })
    .where(eq(familyLevels.level, level));
  return c.json({ ok: true });
});
