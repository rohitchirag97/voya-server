// "Hide my identity" (SVIP6): to everyone else the person is a "Mystery User" with no picture, level, medal, badges,
// SVIP tier, IDs, charisma or relationships. Applied once, to everything the server sends (HTTP JSON and socket
// events, see app.ts and io.ts), so every screen and every future one is covered without each query knowing.
// Pure: `hidden` maps the hidden people's ids to their real names (services/svip.ts keeps it fresh).

export const MYSTERY_NAME = "Mystery User";

// What a hidden person's card shows instead (only the keys the object already has are touched).
const BLANK: Record<string, unknown> = {
  displayName: MYSTERY_NAME,
  avatarUrl: null,
  gender: null,
  badges: [],
  pinnedBadges: [],
  relationships: [],
  svip: 0,
  frameId: null,
  bubbleId: null,
  avatarFrame: null,
  cardDecor: null,
  chatBubble: null,
  seatMedal: false,
  staffRole: null,
  vTag: null,
  vTags: [],
  specialId: null,
  publicId: 0,
  family: null,
  inRoom: null,
  ownRoom: null,
  followers: 0,
  following: 0,
  friends: 0,
  posts: 0,
  likes: 0,
  online: false,
  lastSeenAt: null,
  bio: null,
  birthday: null,
  hometown: null,
  interests: [],
  coverUrls: [],
  adminRooms: [],
  hiddenMedals: [],
  isFollowing: false,
  followsMe: false,
};
const DROP = ["level", "xp", "specialIdStyle", "week", "entryFx", "entryTier", "fullTier", "seatTier", "charisma", "contribution"];

// Does the value mention any hidden id (as a value or a key)? Cheap first pass, so most payloads go out untouched.
function mentions(v: unknown, hidden: Map<string, string>, depth = 0): boolean {
  if (depth > 12 || v === null || typeof v !== "object") return typeof v === "string" && hidden.has(v);
  if (Array.isArray(v)) return v.some((x) => mentions(x, hidden, depth + 1));
  if (Object.getPrototypeOf(v) !== Object.prototype) return false; // Dates, Buffers: never user cards
  return Object.entries(v).some(([k, x]) => hidden.has(k) || mentions(x, hidden, depth + 1));
}

// Text fields that may carry a name ("X entered the room", "X sent a Rose", "@X hi").
const TEXT = new Set(["body", "text", "message", "by", "title"]);

// `payload` as `viewer` should see it (viewer null: a broadcast, so nobody is shown their own real name there).
export function maskIdentity<T>(payload: T, hidden: Map<string, string>, viewer: string | null): T {
  if (!hidden.size) return payload;
  const others = viewer && hidden.has(viewer) ? new Map([...hidden].filter(([id]) => id !== viewer)) : hidden;
  if (!others.size || !mentions(payload, others)) return payload;
  const names = [...others.values()].filter((n) => n && n.trim().length >= 2);
  const walk = (v: unknown, key: string, depth: number): unknown => {
    if (depth > 12 || v === null || typeof v !== "object") {
      if (typeof v === "string" && TEXT.has(key)) return names.reduce((s, n) => s.split(n).join(MYSTERY_NAME), v);
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, depth + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype) return v;
    const o = v as Record<string, unknown>;
    const id = typeof o.userId === "string" ? o.userId : typeof o.id === "string" && "displayName" in o ? o.id : null;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) {
      if (others.has(k)) { // maps keyed by user: names become the mystery name, numbers (charisma) go
        if (typeof x === "string") out[k] = MYSTERY_NAME;
        continue;
      }
      out[k] = walk(x, k, depth + 1);
    }
    if (id && others.has(id)) {
      for (const [k, x] of Object.entries(BLANK)) if (k in out) out[k] = x;
      for (const k of DROP) delete out[k];
      out.mystery = true; // the app shows a bare card (name, blank picture) and no role tags for them
    }
    return out;
  };
  return walk(payload, "", 0) as T;
}
