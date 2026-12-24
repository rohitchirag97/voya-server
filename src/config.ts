const need = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`Missing env ${key}`);
  return v;
};

export const config = {
  env: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: need("DATABASE_URL"),
  jwtSecret: need("JWT_SECRET"),
  zegoAppId: Number(need("ZEGO_APP_ID")),
  zegoServerSecret: need("ZEGO_SERVER_SECRET"),
  seatGraceMs: Number(process.env.SEAT_GRACE_MS ?? 30_000), // connection lost: time to come back before the seat frees up
  seatQuickGraceMs: Number(process.env.SEAT_QUICK_GRACE_MS ?? 0), // app closed (connection closed cleanly): the seat frees at once
  signupBonusCoins: Number(process.env.SIGNUP_BONUS_COINS ?? 0),
  // In-app recharge without payment (provider DEV). Off unless explicitly turned on: only tests and local dev set it.
  allowTestRecharge: process.env.ALLOW_TEST_RECHARGE === "1",
  // OAuth "Web application" client ID; Google sign-in is off when unset.
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  // apitxt.com SMS key for login OTPs; unset = codes are only logged (refused in production).
  apitxtAuthKey: process.env.APITXT_AUTH_KEY ?? "",
  // Google Play in-app purchases: the service account JSON key (Play Console > API access), base64. Unset = off.
  googlePlayServiceAccount: process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_B64 ?? "",
  googlePlayPackage: process.env.GOOGLE_PLAY_PACKAGE ?? "com.voyalive",
  // Phone notifications (Firebase Cloud Messaging): the Firebase service account JSON key, base64. Unset = off.
  fcmServiceAccount: process.env.FCM_SERVICE_ACCOUNT_B64 ?? "",
  uploadsDir:process.env.UPLOADS_DIR ?? "uploads",
  // Cashfree payments (UPI and cards): app id and secret from the Cashfree dashboard; CASHFREE_ENV "production" or
  // "sandbox". Unset = UPI and Card are hidden in the app.
  cashfreeAppId: process.env.CASHFREE_APP_ID ?? "",
  cashfreeSecret: process.env.CASHFREE_SECRET ?? "",
  cashfreeEnv: process.env.CASHFREE_ENV === "production" ? "production" : "sandbox",
  // This server's public address (payment return pages and webhooks).
  publicUrl: (process.env.PUBLIC_URL ?? "https://voyalive.tech").replace(/\/$/, ""),
  // Where shared room links send people without the app: the Play Store page once published; empty = our /download page.
  appStoreUrl: process.env.APP_STORE_URL ?? "",
  // Paid launch moment (ISO time): the panel's Analytics counts nothing before it. Unset = no cut-off.
  launchAt: process.env.LAUNCH_AT ? new Date(process.env.LAUNCH_AT) : null,
};

if (config.launchAt && Number.isNaN(config.launchAt.getTime())) throw new Error("LAUNCH_AT must be an ISO time");

if (config.zegoServerSecret.length !== 32) {
  throw new Error("ZEGO_SERVER_SECRET must be exactly 32 characters");
}
