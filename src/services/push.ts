import { createSign } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db";
import { pushTokens } from "../db/schema";

// Phone notifications through Firebase Cloud Messaging, for when the app is closed (an open app hears the socket).
// Data-only messages: the app's own receiver (PushService.kt) shows them, so the phone's notification settings and the
// app's Settings > Notifications switches apply, and a message and its socket copy replace each other (same tag).
// Off until FCM_SERVICE_ACCOUNT_B64 is set.
type Account = { client_email: string; private_key: string; project_id: string };
let account: Account | null = null;
let token: { value: string; expires: number } | null = null;
const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

async function accessToken(a: Account) {
  if (token && token.expires > Date.now() + 60_000) return token.value;
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
    JSON.stringify({ iss: a.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }),
  )}`;
  const jwt = `${body}.${createSign("RSA-SHA256").update(body).sign(a.private_key).toString("base64url")}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  if (!res.ok) throw new Error(`FCM auth failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  token = { value: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return token.value;
}

export const pushOn = () => !!config.fcmServiceAccount;

// This phone's FCM token for the signed-in user (a token moves to whoever signs in on that phone).
export async function saveToken(userId: string, t: string) {
  await db.insert(pushTokens).values({ token: t, userId }).onConflictDoUpdate({ target: pushTokens.token, set: { userId, updatedAt: new Date() } });
}
export const dropToken = (t: string) => db.delete(pushTokens).where(eq(pushTokens.token, t));

// kind: dm | family | follow. tag: one notification per tag (a newer one replaces it). Never throws: a failed
// notification must not fail what triggered it.
export function sendPush(userIds: string[], m: { kind: string; tag: string; title: string; body: string }) {
  if (!pushOn() || !userIds.length) return;
  void (async () => {
    account ??= JSON.parse(Buffer.from(config.fcmServiceAccount, "base64").toString()) as Account;
    const rows = await db.select({ token: pushTokens.token }).from(pushTokens).where(inArray(pushTokens.userId, userIds));
    if (!rows.length) return;
    const bearer = await accessToken(account);
    const dead: string[] = [];
    await Promise.all(
      rows.map(async ({ token: to }) => {
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account!.project_id}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ message: { token: to, data: { ...m, body: m.body.slice(0, 300) }, android: { priority: "HIGH", ttl: "86400s" } } }),
        });
        if (res.status === 404 || res.status === 400) dead.push(to); // uninstalled, or a token that's no good
      }),
    );
    if (dead.length) await db.delete(pushTokens).where(inArray(pushTokens.token, dead));
  })().catch((e) => console.error(JSON.stringify({ level: "error", msg: "push-failed", err: String(e) })));
}
