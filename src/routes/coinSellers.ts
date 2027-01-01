import { and, asc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db";
import { coinSellers, SELLER_PAY_METHODS, users } from "../db/schema";
import { json, requireAuth, schemas, type Env } from "../http";
import { rateLimit } from "../lib/rateLimit";
import { findUserByRef } from "../services/auth";
import { offer } from "../services/roleOffers";
import { HOME_COUNTRY } from "../services/countries";
import { assertCanAppoint, payOptions, removeSub, sell, sellerWallet, topUpSub } from "../services/sellers";
import { userSummary } from "../services/rooms";
import { AppError } from "../lib/errors";

export const coinSellerRoutes = new Hono<Env>();
coinSellerRoutes.use("/coin-sellers", requireAuth);
coinSellerRoutes.use("/coin-sellers/*", requireAuth);

// Approved sellers from my own country (none chosen yet = India), longest-serving first.
coinSellerRoutes.get("/coin-sellers", async (c) => {
  const country = c.get("user").country ?? HOME_COUNTRY;
  const options = payOptions(country);
  const rows = await db
    .select({ ...userSummary, publicId: users.publicId, specialId: users.specialId, since: coinSellers.decidedAt, payMethods: coinSellers.payMethods })
    .from(coinSellers)
    .innerJoin(users, eq(users.id, coinSellers.userId))
    .where(and(eq(coinSellers.status, "APPROVED"), sql`coalesce(${users.country}, ${HOME_COUNTRY}) = ${country}`))
    .orderBy(asc(coinSellers.decidedAt));
  return c.json({ sellers: rows.map((r) => ({ ...r, payMethods: options.filter((m) => r.payMethods.includes(m)) })) });
});

// My application, if any (status null = never applied).
coinSellerRoutes.get("/coin-sellers/me", async (c) => {
  const [row] = await db
    .select({ status: coinSellers.status, appliedAt: coinSellers.appliedAt })
    .from(coinSellers)
    .where(eq(coinSellers.userId, c.get("user").id));
  return c.json(row ?? { status: null, appliedAt: null });
});

// No applying from the app: staff appoint sellers (admin panel > Users & roles, or Coin sellers).

// A seller sets the ways they take payment (shown on the sellers list).
coinSellerRoutes.put("/coin-sellers/me/pay-methods", async (c) => {
  const { methods } = await json(c, z.object({ methods: z.array(z.enum(SELLER_PAY_METHODS)).max(SELLER_PAY_METHODS.length) }));
  const payMethods = payOptions(c.get("user").country).filter((m) => methods.includes(m)); // their country's only, fixed order, no repeats
  const [row] = await db
    .update(coinSellers)
    .set({ payMethods })
    .where(and(eq(coinSellers.userId, c.get("user").id), eq(coinSellers.status, "APPROVED")))
    .returning({ payMethods: coinSellers.payMethods });
  if (!row) throw new AppError("NOT_A_SELLER", 403, "You are not an approved coin seller");
  return c.json(row);
});

// ---------- seller wallet (approved sellers only; each call re-checks) ----------

coinSellerRoutes.get("/coin-sellers/wallet", async (c) => c.json(await sellerWallet(c.get("user"))));

// Sell: seller wallet -> any user's main wallet (`to` = profile ID, special ID or name; your own works too).
coinSellerRoutes.post("/coin-sellers/wallet/sell", async (c) => {
  const b = await json(c, z.object({ to: z.string().trim().min(1).max(40), amount: schemas.coins, idempotencyKey: schemas.idempotencyKey }));
  rateLimit(`sellerMove:${c.get("user").id}`, 60, 60_000);
  return c.json(await sell(c.get("user"), await findUserByRef(b.to), b.amount, b.idempotencyKey));
});

coinSellerRoutes.post("/coin-sellers/sub-sellers", async (c) => {
  const b = await json(c, z.object({ user: z.string().trim().min(1).max(40) }));
  const sub = await findUserByRef(b.user);
  await assertCanAppoint(c.get("user"), sub);
  return c.json(await offer(c.get("user"), sub, { kind: "SUB_SELLER" }), 201); // starts when they accept
});

coinSellerRoutes.post("/coin-sellers/sub-sellers/:userId/topup", async (c) => {
  const subId = schemas.uuid.parse(c.req.param("userId"));
  const b = await json(c, z.object({ amount: schemas.coins, idempotencyKey: schemas.idempotencyKey }));
  rateLimit(`sellerMove:${c.get("user").id}`, 60, 60_000);
  return c.json(await topUpSub(c.get("user"), subId, b.amount, b.idempotencyKey));
});

coinSellerRoutes.delete("/coin-sellers/sub-sellers/:userId", async (c) => c.json(await removeSub(c.get("user"), schemas.uuid.parse(c.req.param("userId")))));
