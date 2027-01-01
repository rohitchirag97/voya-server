import { Server as Engine } from "@socket.io/bun-engine";
import { auditMiddleware } from "./services/audit";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { requestId } from "hono/request-id";
import { join } from "node:path";
import { GIFT_FILES_DIR } from "./services/giftAdmin";
import { EVENT_FILES_DIR } from "./services/events";
import { eventRoutes } from "./routes/events";
import { noticePagePath, noticeRoutes } from "./routes/notices";
import { itemRoutes } from "./routes/items";
import { svipRoutes } from "./routes/svip";
import { mallRoutes } from "./routes/mall";
import * as cashfree from "./services/cashfree";
import { config } from "./config";
import { levelBadgeRoutes } from "./routes/levelBadges";
import { splashRoutes } from "./routes/splashes";
import { ITEM_FILES_DIR } from "./services/items";
import type { Env } from "./http";
import { io } from "./io";
import { toSafeError } from "./lib/errors";
import { COINS_PER_DOLLAR } from "./lib/money";
import { levelTable } from "./lib/salaryLevels";
import { MIN_WITHDRAWAL_PAISE } from "./services/cash";
import { DIAMOND_SHARE_PERCENT } from "./services/diamonds";
import { PAISE_PER_COIN } from "./services/recharge";
import { account } from "./routes/account";
import { admin } from "./routes/admin";
import { dm } from "./routes/dm";
import { coinSellerRoutes } from "./routes/coinSellers";
import { links } from "./routes/links";
import { cpRoutes } from "./routes/cp";
import { familyRoutes } from "./routes/families";
import { checkinRoutes } from "./routes/checkin";
import { agencyRoutes } from "./routes/agencies";
import { teamRoutes } from "./routes/team";
import { postRoutes } from "./routes/posts";
import { roomRoutes } from "./routes/rooms";
import { support } from "./routes/support";
import { taskRoutes } from "./routes/tasks";
import "./socket";
import { maskIdentity } from "./lib/mystery";
import { hiddenIdentities } from "./services/svip";

export const app = new Hono<Env>();

app.use(requestId());
app.use(async (c, next) => {
  const t = performance.now();
  await next();
  // Never log bodies or tokens.
  // userId: who did it (staff actions included), so the log answers "who changed this".
  console.log(JSON.stringify({ level: "info", reqId: c.get("requestId"), userId: c.get("user")?.id, method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - t) }));
});

// Audit log (services/audit.ts): staff and business-team changes, wherever they're made.
app.use("/v1/*", auditMiddleware);

// Hide my identity: every JSON answer of the app's API goes through maskIdentity (lib/mystery.ts), as the person
// asking sees it. The admin website (/v1/admin) sees real names.
app.use("/v1/*", async (c, next) => {
  await next();
  if (!hiddenIdentities.size || c.req.path.startsWith("/v1/admin") || !c.res.headers.get("content-type")?.includes("application/json")) return;
  const body = await c.res.clone().json().catch(() => undefined);
  if (body === undefined) return;
  const shown = maskIdentity(body, hiddenIdentities, c.get("user")?.id ?? null);
  if (shown === body) return;
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  c.res = new Response(JSON.stringify(shown), { status: c.res.status, headers });
});

app.onError((e, c) => {
  const { status, code, message, data } = toSafeError(e);
  return c.json({ error: { code, message, ...(data && { data }), requestId: c.get("requestId") } }, status);
});

app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "Not found", requestId: c.get("requestId") } }, 404));

app.get("/health", (c) => c.json({ ok: true }));

// ---------- Cashfree (UPI and cards) ----------
// The webhook: signed by Cashfree; the order is then asked about directly before any coins move (services/cashfree.ts).
app.post("/v1/pay/cashfree/webhook", async (c) => {
  const raw = await c.req.text();
  if (!cashfree.webhookSignatureOk(raw, c.req.header("x-webhook-timestamp"), c.req.header("x-webhook-signature"))) return c.json({ ok: false }, 401);
  const orderId = (JSON.parse(raw) as { data?: { order?: { order_id?: string } } }).data?.order?.order_id;
  if (orderId?.startsWith("vl_")) await cashfree.settleOrder(orderId); // a failure answers 500, so Cashfree sends it again
  return c.json({ ok: true });
});
// Checkout: opened in the phone's browser (so UPI apps open from it); hands straight over to Cashfree's own page.
app.get("/pay/cashfree", (c) => {
  const session = c.req.query("session") ?? "";
  if (!/^[A-Za-z0-9_\-]{10,400}$/.test(session)) return c.text("Bad link", 400);
  return c.html(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VoyaLive payment</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;color:#333}</style></head>
<body><p>Opening secure payment…</p>
<script src="https://sdk.cashfree.com/js/v3/cashfree.js"></script>
<script>Cashfree({ mode: ${JSON.stringify(config.cashfreeEnv)} }).checkout({ paymentSessionId: ${JSON.stringify(session)}, redirectTarget: "_self" });</script>
</body></html>`);
});
// Where Cashfree sends the browser afterwards: back to the app, which checks the order and shows the coins.
app.get("/pay/return", (c) =>
  c.html(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VoyaLive payment</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;text-align:center;color:#222}a{display:inline-block;margin-top:16px;padding:14px 28px;border-radius:999px;background:#0a8f9c;color:#fff;font-weight:700;text-decoration:none}</style></head>
<body><div><h2>Payment finished</h2><p>Go back to VoyaLive: your coins show in your wallet once the payment is confirmed.</p><a href="voyalive://pay">Back to VoyaLive</a></div></body></html>`),
);
// Public (no login): the host salary policy for the website's /salary page. Registered before the /v1 routers, whose
// auth middleware would otherwise cover it.
app.get("/v1/salary-policy", (c) =>
  c.json({ ...levelTable(), diamondSharePercent: DIAMOND_SHARE_PERCENT, rupeesPerCoin: PAISE_PER_COIN / 100, minWithdrawalRupees: MIN_WITHDRAWAL_PAISE / 100, coinsPerDollar: COINS_PER_DOLLAR }),
);
app.route("/", links); // shareable room links (/r/:roomId) and the install page (/download)
// HTML5 mini-games, opened in a WebView over the room. The socket client comes from the installed socket.io, so versions always match.
// chess.js for the chess board page (the same rules the server checks moves with).
app.get("/games/chess/chess.js", () => new Response(Bun.file(`${import.meta.dir}/../node_modules/chess.js/dist/esm/chess.js`), { headers: { "content-type": "text/javascript; charset=utf-8" } }));
app.get("/games/socket.io.min.js", () => new Response(Bun.file(`${import.meta.dir}/../node_modules/socket.io/client-dist/socket.io.min.js`)));
// Files added in the admin panel: gift icons and animations (services/giftAdmin.ts), event banners and headers
// (services/events.ts), prize items (services/items.ts). Each upload has a fresh name: cached forever.
const UPLOAD_NAME = /^[0-9a-f-]{36}\.(png|jpg|webp|svga)$/;
app.get("/games/:dir{gifts|events|items}/:name", async (c) => {
  const name = c.req.param("name");
  const dir = { gifts: GIFT_FILES_DIR, events: EVENT_FILES_DIR, items: ITEM_FILES_DIR }[c.req.param("dir") as "gifts" | "events" | "items"];
  const f = Bun.file(join(dir(), name));
  if (!UPLOAD_NAME.test(name) || !(await f.exists())) return c.notFound();
  const type = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", svga: "application/octet-stream" }[name.split(".").pop()!]!;
  return new Response(f, { headers: { "content-type": type, "cache-control": "public, max-age=31536000, immutable" } });
});
// A notice whose banner opens a designed page comes in as an event (routes/notices.ts): send it on to that page.
app.get("/games/event/", async (c, next) => {
  const to = await noticePagePath(c.req.query("id"));
  return to ? c.redirect(to) : next();
});
app.use(
  "/games/*",
  serveStatic({
    root: `${import.meta.dir}/../public`,
    // Effects and gift icons are big and rarely change: phones keep them for a week, so a gift sent again (or in the
    // next session) plays at once. Pages and scripts stay uncached so updates show straight away.
    onFound: (path, c) => {
      if (/\.(svga|png)$|\/race\/assets\//.test(path)) c.header("Cache-Control", "public, max-age=604800");
    },
  }),
);
app.route("/v1", account);
app.route("/v1", eventRoutes); // before roomRoutes, whose "*" auth would run a second time
app.route("/v1", noticeRoutes);
app.route("/v1", taskRoutes); // before roomRoutes, whose "*" auth would run a second time
app.route("/v1", itemRoutes);
app.route("/v1", svipRoutes);
app.route("/v1", mallRoutes);
app.route("/v1", levelBadgeRoutes);
app.route("/v1", splashRoutes);
app.route("/v1", admin); // before roomRoutes, whose "*" auth would run a second time
app.route("/v1", postRoutes); // before roomRoutes, whose "*" auth would cover the public /uploads too
app.route("/v1", roomRoutes);
app.route("/v1", dm);
app.route("/v1", support);
app.route("/v1", coinSellerRoutes);
app.route("/v1", cpRoutes);
app.route("/v1", familyRoutes);
app.route("/v1", checkinRoutes);
app.route("/v1", agencyRoutes);
app.route("/v1", teamRoutes);

// Heartbeat every 10s, dead after 8s more without a reply: a phone that silently lost its connection is noticed in
// ~18s (the defaults took up to 45s), so its seat is freed sooner.
const engine = new Engine({ path: "/socket.io/", pingInterval: 10_000, pingTimeout: 8_000 });
io.bind(engine);

export function serve(port: number) {
  const { websocket } = engine.handler();
  return Bun.serve({
    port,
    idleTimeout: 30, // must exceed the engine's 10s pingInterval
    websocket,
    fetch(req, server) {
      if (new URL(req.url).pathname === "/socket.io/") return engine.handleRequest(req, server);
      return app.fetch(req, server);
    },
  });
}