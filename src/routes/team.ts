import { Hono } from "hono";
import { z } from "zod";
import { json, requireAuth, schemas, type Env } from "../http";
import { findUserByRef } from "../services/auth";
import { listItems } from "../services/items";
import { requirePerm } from "../services/roles";
import { teamMonth } from "../services/salaries";
import * as offers from "../services/roleOffers";
import * as team from "../services/team";

// The business team (services/team.ts), for the app's My team screen and the panel's Team page.
export const teamRoutes = new Hono<Env>();
teamRoutes.use("/team/*", requireAuth);
teamRoutes.use("/team", requireAuth);

const role = z.enum(team.TEAM_ROLES);
const userId = (c: { req: { param: (k: "userId") => string } }) => schemas.uuid.parse(c.req.param("userId"));

teamRoutes.get("/team", async (c) => c.json(await team.myTeam(c.get("user"))));
// A role offered to me (services/roleOffers.ts): see it, accept it, or reject it.
teamRoutes.get("/team/offer", async (c) => c.json(await offers.mine(c.get("user"))));
teamRoutes.post("/team/offer/accept", async (c) => c.json(await offers.accept(c.get("user"))));
teamRoutes.post("/team/offer/reject", async (c) => c.json(await offers.reject(c.get("user"))));
teamRoutes.get("/team/month", async (c) => c.json(await teamMonth(c.get("user"))));
// user: their profile ID or special ID (the app checks the name first).
teamRoutes.post("/team", async (c) => {
  const b = await json(c, z.object({ user: z.string().trim().min(1).max(40), role, agencyName: z.string().trim().min(1).max(40).optional(), agencyKind: z.enum(["AUDIO", "LIVE"]).optional() }));
  return c.json(await team.add(c.get("user"), await findUserByRef(b.user), b.role, b.agencyName, b.agencyKind));
});

teamRoutes.get("/team/pending", requirePerm("team.approve"), async (c) => c.json({ pending: await team.pending() }));
teamRoutes.post("/team/:userId/approve", requirePerm("team.approve"), async (c) => c.json(await team.approve(c.get("user"), userId(c))));
teamRoutes.post("/team/:userId/reject", requirePerm("team.approve"), async (c) => c.json(await team.reject(userId(c))));
// The whole team, for moving someone under another leader or taking them out.
teamRoutes.get("/team/all", requirePerm("team.approve"), async (c) => c.json({ members: await team.everyone() }));
teamRoutes.post("/team/:userId/move", requirePerm("team.approve"), async (c) => {
  const b = await json(c, z.object({ to: z.string().trim().max(40).nullable() })); // a profile or special ID; null: directly under VoyaLive
  return c.json(await team.move(userId(c), b.to ? await findUserByRef(b.to) : null, c.get("user")));
});
teamRoutes.delete("/team/:userId", requirePerm("team.approve"), async (c) => c.json(await team.remove(userId(c))));

// With the badges and frames to pick from (made in admin panel > Items).
teamRoutes.get("/team/looks", requirePerm("team.approve"), async (c) =>
  c.json({ looks: await team.looks(), items: (await listItems()).filter((i) => i.kind === "BADGE" || i.kind === "AVATAR_FRAME") }),
);
teamRoutes.put("/team/looks/:role", requirePerm("roles.manage"), async (c) => {
  const b = await json(c, z.object({ badgeId: z.string().min(1).max(64).nullable(), frameId: z.string().min(1).max(64).nullable() }));
  return c.json(await team.setLook(role.parse(c.req.param("role")), b.badgeId, b.frameId));
});
