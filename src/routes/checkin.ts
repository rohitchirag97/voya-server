import { Hono } from "hono";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { json, requireAuth, type Env } from "../http";
import { AppError } from "../lib/errors";
import { db } from "../db";
import { checkinDays } from "../db/schema";
import * as checkin from "../services/checkin";
import { listItems } from "../services/items";
import { requirePerm } from "../services/roles";
import { rewardItem } from "./events";

export const checkinRoutes = new Hono<Env>();
checkinRoutes.use("/checkin", requireAuth);
checkinRoutes.use("/checkin/*", requireAuth);

// The 7 days, what's claimed, and whether today's reward is waiting (the app's popup and Tasks card).
checkinRoutes.get("/checkin", async (c) => c.json(await checkin.status(c.get("user"))));
checkinRoutes.post("/checkin/claim", async (c) => c.json(await checkin.claim(c.get("user"))));

// ---------- admin panel > Check-in (same staff as Events) ----------
checkinRoutes.use("/admin/checkin", requireAuth, requirePerm("events.manage"));
checkinRoutes.use("/admin/checkin/*", requireAuth, requirePerm("events.manage"));
checkinRoutes.get("/admin/checkin", async (c) => c.json({ ...(await checkin.daysWithLabels()), items: await listItems() }));
checkinRoutes.patch("/admin/checkin/:day{[1-7]}", async (c) => {
  const { rewards } = await json(c, z.object({ rewards: z.array(rewardItem).max(10) }));
  const [row] = await db.update(checkinDays).set({ rewards }).where(eq(checkinDays.day, Number(c.req.param("day")))).returning();
  if (!row) throw new AppError("NOT_FOUND", 404, "No such day");
  return c.json({ ok: true });
});
