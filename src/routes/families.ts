import { Hono } from "hono";
import { z } from "zod";
import { json, requireAuth, schemas, type Env } from "../http";
import { AppError } from "../lib/errors";
import * as families from "../services/families";
import { store } from "./posts";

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
  return c.json(await families.create(c.get("user"), b.name), 201);
});

familyRoutes.get("/families/:id", async (c) => c.json(await families.detail(c.get("user").id, id(c))));
familyRoutes.delete("/families/:id", async (c) => (await families.disband(c.get("user"), id(c)), c.json({ disbanded: true })));
familyRoutes.post("/families/:id/join", async (c) => c.json(await families.join(c.get("user"), id(c))));
familyRoutes.delete("/families/:id/join", async (c) => (await families.cancelRequest(c.get("user"), id(c)), c.json({ cancelled: true })));
familyRoutes.patch("/families/:id", async (c) => {
  const b = await json(c, z.object({ joinApproval: z.boolean().optional(), name: z.string().trim().min(2, "At least 2 characters").max(20).optional() }));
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
  const b = await json(c, z.object({ role: z.enum(["ADMIN", "MEMBER"]) }));
  await families.setRole(c.get("user"), id(c), member(c), b.role);
  return c.json({ role: b.role });
});
familyRoutes.delete("/families/:id/members/:userId", async (c) => (await families.kick(c.get("user"), id(c), member(c)), c.json({ removed: true })));
