import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db";
import { users, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";
import { HOME_COUNTRY } from "./countries";
import { credit, PACKAGES } from "./recharge";

// Coins paid by UPI or card through Cashfree (Orders API, version 2023-08-01). The app opens Cashfree's checkout for an
// order this server creates; coins are credited only once Cashfree itself says the order is PAID (asked directly here,
// after its signed webhook or when the app comes back), for the exact package price, to the account in the order's tags.
// Each order credits once (key "cf:<order id>").
export const cashfreeOn = () => !!config.cashfreeAppId && !!config.cashfreeSecret;
// Cashfree charges Indian UPI apps and cards in rupees, so it is only for people in India (no country yet = India).
export const cashfreeFor = (user: User) => cashfreeOn() && (user.country ?? HOME_COUNTRY) === HOME_COUNTRY;
const base = () => (config.cashfreeEnv === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg");
const headers = () => ({ "content-type": "application/json", "x-api-version": "2023-08-01", "x-client-id": config.cashfreeAppId, "x-client-secret": config.cashfreeSecret });

type CfOrder = {
  cf_order_id: string | number;
  order_id: string;
  order_amount: number;
  order_status: "ACTIVE" | "PAID" | "EXPIRED" | "TERMINATED" | "TERMINATION_REQUESTED";
  payment_session_id: string;
  order_tags?: Record<string, string> | null;
};

// A new order for one package, its checkout limited to UPI or to cards.
export async function createOrder(user: User, packageId: string, method: "upi" | "card") {
  if (!cashfreeOn()) throw new AppError("PAYMENTS_NOT_CONFIGURED", 503, "UPI and card payments aren't available yet");
  if (!cashfreeFor(user)) throw new AppError("NOT_IN_COUNTRY", 403, "UPI and card payments are only for India. Use Google Play or a coin seller.");
  const pkg = PACKAGES.find((p) => p.id === packageId && p.upi);
  if (!pkg) throw new AppError("INVALID_PACKAGE", 400);
  rateLimit(`cfOrder:${user.id}`, 10, 60_000);
  const orderId = `vl_${randomUUID().replaceAll("-", "")}`;
  // Cashfree needs a 10-digit phone; accounts signed in with Google may have none (it's only shown on its receipt).
  const phone = /^\+91[6-9]\d{9}$/.test(user.phone ?? "") ? user.phone!.slice(3) : "9999999999";
  const res = await fetch(`${base()}/orders`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      order_id: orderId,
      order_amount: pkg.pricePaise / 100,
      order_currency: "INR",
      customer_details: { customer_id: user.id, customer_phone: phone, customer_name: user.displayName ?? undefined },
      order_meta: {
        return_url: `${config.publicUrl}/pay/return?order_id={order_id}`,
        notify_url: `${config.publicUrl}/v1/pay/cashfree/webhook`,
        payment_methods: method === "upi" ? "upi" : "cc,dc",
      },
      order_tags: { userId: user.id, packageId: pkg.id },
      order_note: `${pkg.coins} VoyaLive coins`,
    }),
  });
  if (!res.ok) throw new AppError("PAYMENT_FAILED", 502, "Couldn't start the payment. Try again.");
  const o = (await res.json()) as CfOrder;
  return { orderId, paymentSessionId: o.payment_session_id, checkoutUrl: `${config.publicUrl}/pay/cashfree?session=${encodeURIComponent(o.payment_session_id)}` };
}

// Ask Cashfree how the order stands and credit the coins if it's paid. `asker`: the app checking on its own order (must
// be the order's account); the webhook passes none.
export async function settleOrder(orderId: string, asker?: string) {
  if (!cashfreeOn()) throw new AppError("PAYMENTS_NOT_CONFIGURED", 503);
  if (!/^vl_[0-9a-f]{32}$/.test(orderId)) throw new AppError("NOT_FOUND", 404, "No such payment");
  const res = await fetch(`${base()}/orders/${orderId}`, { headers: headers() });
  if (res.status === 404) throw new AppError("NOT_FOUND", 404, "No such payment");
  if (!res.ok) throw new AppError("PAYMENT_FAILED", 502, "Couldn't check the payment. Try again.");
  const o = (await res.json()) as CfOrder;
  const userId = o.order_tags?.userId;
  const pkg = PACKAGES.find((p) => p.id === o.order_tags?.packageId);
  if (!userId || !pkg) throw new AppError("NOT_FOUND", 404, "No such payment");
  if (asker && asker !== userId) throw new AppError("NOT_FOUND", 404, "No such payment");
  if (o.order_status !== "PAID") return { status: o.order_status };
  if (Math.round(o.order_amount * 100) !== pkg.pricePaise) throw new AppError("PAYMENT_MISMATCH", 409, "The amount paid doesn't match the package");
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new AppError("USER_NOT_FOUND", 404);
  const r = await credit(user, pkg, "CASHFREE", `cf:${orderId}`, String(o.cf_order_id));
  return { status: "PAID" as const, balance: r.balance, level: r.level, leveledUp: r.leveledUp };
}

// Cashfree's webhook signature: base64(HMAC-SHA256(timestamp + raw body, secret)).
export function webhookSignatureOk(rawBody: string, timestamp: string | undefined, signature: string | undefined) {
  if (!timestamp || !signature || !cashfreeOn()) return false;
  const want = createHmac("sha256", config.cashfreeSecret).update(timestamp + rawBody).digest("base64");
  const a = Buffer.from(want);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
