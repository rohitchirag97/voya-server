import { createSign } from "node:crypto";
import { config } from "../config";
import { AppError } from "../lib/errors";

// Google Play Developer API, signed in as the service account linked in Play Console > API access.
type ServiceAccount = { client_email: string; private_key: string };
let account: ServiceAccount | null = null;
let token: { value: string; expires: number } | null = null;

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

async function accessToken() {
  if (token && token.expires > Date.now() + 60_000) return token.value;
  if (!config.googlePlayServiceAccount) throw new AppError("PAYMENTS_NOT_CONFIGURED", 503, "In-app recharge isn't available yet. Buy coins from an authorised coin seller.");
  account ??= JSON.parse(Buffer.from(config.googlePlayServiceAccount, "base64").toString()) as ServiceAccount;
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({ iss: account.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }),
  )}`;
  const jwt = `${body}.${createSign("RSA-SHA256").update(body).sign(account.private_key).toString("base64url")}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new AppError("PAYMENT_VERIFY_FAILED", 502, `Google auth failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  token = { value: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return token.value;
}

// purchases.products.get. purchaseState: 0 purchased, 1 cancelled, 2 pending. purchaseType: 0 = license-tester purchase.
export type PlayPurchase = { purchaseState?: number; consumptionState?: number; orderId?: string; obfuscatedExternalAccountId?: string; purchaseType?: number };

export async function getPurchase(productId: string, purchaseToken: string): Promise<PlayPurchase | null> {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(config.googlePlayPackage)}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${await accessToken()}` } });
  if (res.status === 400 || res.status === 404 || res.status === 410) return null; // not a real token for this product
  if (!res.ok) throw new AppError("PAYMENT_VERIFY_FAILED", 502, `Google Play check failed (${res.status})`);
  return (await res.json()) as PlayPurchase;
}
