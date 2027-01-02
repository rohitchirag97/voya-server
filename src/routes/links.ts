import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { join } from "node:path";
import { config } from "../config";
import { db } from "../db";
import { posts, rooms, users } from "../db/schema";
import { schemas } from "../http";
import { MYSTERY_NAME } from "../lib/mystery";
import { isHiddenIdentity } from "../services/svip";

// Shareable links (public, no login). /r/<roomId>: a tiny page with a preview card (WhatsApp, Instagram) that opens the
// room in the app, or sends people without the app to install it. /download: the install page.
// shortcut: no domain/HTTPS yet, so Android can't verify App Links; the page launches the app with an intent:// URL
// instead (one browser hop). With a domain, add assetlinks.json + an autoVerify intent filter to skip the browser.
export const links = new Hono();

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const PACKAGE = "com.voyalive";
const APK_FILE = "voyalive.apk"; // kept in the uploads volume (survives redeploys); replaced when a new build ships

// Where people without the app go: the Play Store page once APP_STORE_URL is set, else our download page.
const installUrl = (origin: string) => config.appStoreUrl || `${origin}/download`;

const page = (title: string, head: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${head}
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, sans-serif;
    background: radial-gradient(circle at 30% 10%, #0b3a47, #070d16 70%); color: #fff; }
  .card { width: min(92vw, 380px); text-align: center; padding: 28px 22px; border-radius: 24px; background: rgba(255,255,255,0.07);
    border: 1px solid rgba(255,255,255,0.14); }
  .cover { width: 112px; height: 112px; border-radius: 24px; object-fit: cover; background: #077f8c; }
  h1 { font-size: 22px; margin: 16px 0 6px; } p { color: #93a3b8; margin: 0 0 20px; line-height: 1.4; }
  a.btn { display: block; padding: 14px; border-radius: 999px; font-weight: 800; text-decoration: none; color: #fff; margin-top: 10px;
    background: #077f8c; }
  a.ghost { background: transparent; border: 1px solid rgba(255,255,255,0.25); }
  .brand { margin-top: 18px; font-size: 12px; color: #93a3b8; letter-spacing: 1px; }
</style></head><body><div class="card">${body}<div class="brand">VOYALIVE</div></div></body></html>`;

// A preview card for a shared link. opens: what voyalive:// opens in the app (DeepLinks.tsx).
function sharePage(origin: string, o: { title: string; what: string; image: string | null; path: string; opens: string }) {
  const install = installUrl(origin);
  const cover = o.image ? (o.image.startsWith("/") ? origin + o.image : o.image) : "";
  // Chrome on Android opens the app if it's installed, else goes to the fallback (install page).
  const intent = `intent://${o.opens}#Intent;scheme=voyalive;package=${PACKAGE};S.browser_fallback_url=${encodeURIComponent(install)};end`;
  const head = `
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.what)}">
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(origin + o.path)}">
${cover ? `<meta property="og:image" content="${esc(cover)}">` : ""}`;
  const body = `${cover ? `<img class="cover" src="${esc(cover)}" alt="">` : `<div class="cover"></div>`}
<h1>${esc(o.title)}</h1><p>${esc(o.what)}</p>
<a class="btn" href="${esc(intent)}">Open in VoyaLive</a>
<a class="btn ghost" href="${esc(install)}">Don't have the app? Get it</a>
<script>if (/Android/i.test(navigator.userAgent)) location.href = ${JSON.stringify(intent)};</script>`;
  return page(`${o.title} · VoyaLive`, head, body);
}

links.get("/r/:roomId", async (c) => {
  const origin = new URL(c.req.url).origin;
  const parsed = schemas.uuid.safeParse(c.req.param("roomId"));
  const [room] = parsed.success
    ? await db
        .select({ id: rooms.id, title: rooms.title, coverUrl: rooms.coverUrl, kind: rooms.kind, privacy: rooms.privacy, host: users.displayName })
        .from(rooms)
        .innerJoin(users, eq(users.id, rooms.hostUserId))
        .where(eq(rooms.id, parsed.data))
    : [];
  const install = installUrl(origin);
  if (!room || room.privacy === "PRIVATE") {
    return c.html(page("VoyaLive", "", `<h1>Room not found</h1><p>It may have closed or be private.</p><a class="btn" href="${esc(install)}">Get VoyaLive</a>`), 404);
  }
  const what = room.kind === "LIVE" ? `${room.host ?? "Someone"} is live on VoyaLive` : `Join ${room.host ?? "us"} in this room on VoyaLive`;
  return c.html(sharePage(origin, { title: room.title, what, image: room.coverUrl, path: `/r/${room.id}`, opens: `room/${room.id}` }));
});

// A shared post: who posted it, its picture and text. Under /r/ because the web server already sends that to the API.
links.get("/r/p/:postId", async (c) => {
  const origin = new URL(c.req.url).origin;
  const parsed = schemas.uuid.safeParse(c.req.param("postId"));
  const [post] = parsed.success
    ? await db
        .select({ id: posts.id, caption: posts.caption, image: posts.image, userId: users.id, author: users.displayName, noScreenshots: users.noScreenshots })
        .from(posts)
        .innerJoin(users, eq(users.id, posts.userId))
        .where(eq(posts.id, parsed.data))
    : [];
  if (!post) return c.html(page("VoyaLive", "", `<h1>Post not found</h1><p>It may have been deleted.</p><a class="btn" href="${esc(installUrl(origin))}">Get VoyaLive</a>`), 404);
  const author = isHiddenIdentity(post.userId) ? MYSTERY_NAME : post.author ?? "Someone";
  return c.html(
    sharePage(origin, {
      title: `${author} on VoyaLive`,
      what: post.caption ? (post.caption.length > 200 ? `${post.caption.slice(0, 200)}…` : post.caption) : "See this post on VoyaLive",
      image: post.image && !post.noScreenshots ? `/v1/uploads/${post.image}` : null, // they don't want their pictures saved
      path: `/r/p/${post.id}`,
      opens: `post/${post.id}`,
    }),
  );
});

links.get("/download", (c) =>
  c.html(
    page(
      "Get VoyaLive",
      `<meta property="og:title" content="Get VoyaLive"><meta property="og:description" content="Voice rooms, live streams and friends.">`,
      `<div class="cover"></div><h1>VoyaLive</h1><p>Voice rooms, live streams, games and friends.</p>
<a class="btn" href="/download/${APK_FILE}">Install for Android</a>
<p style="margin-top:14px;font-size:12px">After downloading, open the file and allow installing from this source if your phone asks.</p>`,
    ),
  ),
);

links.get(`/download/${APK_FILE}`, async (c) => {
  const f = Bun.file(join(config.uploadsDir, APK_FILE));
  if (!(await f.exists())) return c.text("The download isn't available yet.", 404);
  return new Response(f, {
    headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": `attachment; filename="${APK_FILE}"`, "cache-control": "no-cache" },
  });
});
