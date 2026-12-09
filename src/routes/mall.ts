import { Hono } from "hono";
import { requireAuth, type Env } from "../http";
import { buy, listMall } from "../services/mall";

// The Mall: what's on sale and buying it with coins (services/mall.ts).
export const mallRoutes = new Hono<Env>();
mallRoutes.use("/mall", requireAuth);
mallRoutes.use("/mall/*", requireAuth);
mallRoutes.get("/mall", async (c) => c.json(await listMall(c.get("user").id)));
mallRoutes.post("/mall/:id/buy", async (c) => c.json(await buy(c.get("user"), c.req.param("id"))));
