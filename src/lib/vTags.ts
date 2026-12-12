// V tags: a verification mark staff give by hand in the admin panel (Users > a user > V tag), one kind per person.
// The app draws a "V" in the kind's colour next to the name; tapping it shows the label.
export const V_TAGS = [
  { key: "VERIFIED", label: "Verified", color: "#2F9BFF" },
  { key: "SINGER", label: "Verified Singer", color: "#FF3D8B" },
  { key: "HOST", label: "Verified Host", color: "#8B5CF6" },
  { key: "CREATOR", label: "Verified Creator", color: "#14B8A6" },
  { key: "STAR", label: "Verified Star", color: "#F5A623" },
] as const;
export type VTagKey = (typeof V_TAGS)[number]["key"];
export const V_TAG_KEYS = V_TAGS.map((t) => t.key) as [VTagKey, ...VTagKey[]];
