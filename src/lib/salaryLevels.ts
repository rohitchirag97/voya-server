// Host salary levels (the website's /salary page shows the same table). Targets follow the market's 30-level ladder.
// A host reaches the highest level whose diamond AND mic-hour targets they met this month, and is paid that level's
// fixed salary: target diamonds × ₹0.00525 (36.75% of the gifts' price; +5% on 2026-12-23). Diamonds above the target don't add to it.

export const RUPEES_PER_DIAMOND = 0.00525;
// What an early conversion took out of a pool: 2 diamonds = 1 coin, ₹0.005 a diamond on both sheets.
export const CONVERT_RUPEES_PER_DIAMOND = 0.005;
export const AGENCY_SHARE = 0.1; // the owner earns 10% of each host's salary (25% until 2026-12-23)
// The agency owner's team upline (first of each role above them) earns this share of the gift price of every diamond
// their agencies' hosts earned in the month, as cash. Coin sellers never count.
export const TEAM_SHARES = { BD: 0.03, ADMIN: 0.02, SUPER_ADMIN: 0.01 } as const;
export const COIN_BONUS = 0.2; // a host who takes their salary as coins gets 20% more
export const AGENCY_MIN_HOSTS = 10; // hosts at level 1+ an agency should have each month (flagged to staff, not enforced)

export const MIC = { minSessionMinutes: 10, maxMinutesPerDay: 120 }; // shorter stretches don't count; each India day caps at 2 h

// [diamonds, mic hours]
const TARGETS: [number, number][] = [
  [15_000, 30], [43_000, 0], [74_000, 0], [120_000, 0], [170_000, 0], [220_000, 0], [300_000, 0], [450_000, 0], [590_000, 0], [730_000, 0],
  [880_000, 0], [1_100_000, 0], [1_300_000, 0], [1_400_000, 0], [1_700_000, 0], [2_200_000, 0], [2_900_000, 0], [3_600_000, 0], [4_300_000, 0], [5_700_000, 0],
  [7_100_000, 0], [8_500_000, 0], [9_900_000, 0], [11_000_000, 0], [13_000_000, 0], [14_000_000, 0], [22_000_000, 0], [29_000_000, 0], [44_000_000, 0], [52_000_000, 0],
];
export const LEVELS = TARGETS.map(([diamonds, hours], i) => ({ level: i + 1, diamonds, hours }));
type Level = (typeof LEVELS)[number];

// ---------- Live agencies (LIVE_SALARY_SHEET.md) ----------
// Host 58.8% of gift value (₹0.0084 a diamond; +5% on 2026-12-23) + agency 10% of that. 20 levels: L1 ₹8,400, each
// level +30%; diamond targets stay where they were set at ₹0.008 a diamond (L1 ₹8,000, +30% a level, to ₹100).
// L1–L4 also need live hours and valid days (a day with an hour live) this month, fewer as the level rises; L5+ need
// none. Only live-stream gifts count.
export type Sheet = "AUDIO" | "LIVE";
export const LIVE_RUPEES_PER_DIAMOND = 0.0084;
export const LIVE_VALID_DAY_MINUTES = 60;
const liveActivity = (l: number): [number, number] => ([[40, 20], [30, 15], [20, 10], [10, 5]][l - 1] ?? [0, 0]) as [number, number];
export const LIVE_LEVELS = Array.from({ length: 20 }, (_, i) => {
  const diamonds = Math.round((Math.round((8000 * 1.3 ** i) / 100) * 100) / 0.008);
  const [hours, days] = liveActivity(i + 1);
  return { level: i + 1, diamonds, hours, days, salary: Math.round(diamonds * LIVE_RUPEES_PER_DIAMOND) };
});

export const salaryOf = (l: Level) => Math.round(l.diamonds * RUPEES_PER_DIAMOND);
// Coins for a salary paid as coins (₹0.01 a coin, plus the bonus).
export const salaryCoins = (paise: number) => Math.floor(paise * (1 + COIN_BONUS));

// Everything the app and the website's /salary page show about levels. This file is the only copy of these numbers.
export const levelTable = () => ({
  levels: LEVELS.map((l) => ({ ...l, salary: salaryOf(l) })),
  mic: MIC,
  agencyShare: AGENCY_SHARE,
  teamShares: TEAM_SHARES,
  coinBonus: COIN_BONUS,
  agencyMinHosts: AGENCY_MIN_HOSTS,
  rupeesPerDiamond: RUPEES_PER_DIAMOND,
  live: { levels: LIVE_LEVELS, rupeesPerDiamond: LIVE_RUPEES_PER_DIAMOND, validDayMinutes: LIVE_VALID_DAY_MINUTES },
});

// Where a host stands this month: level reached, its salary, and what the next level still needs.
// micMinutes: mic time (audio) or live time (live). validDays: live only.
export function standing(diamonds: number, micMinutes: number, sheet: Sheet = "AUDIO", validDays = 0) {
  const table = sheet === "LIVE" ? LIVE_LEVELS : LEVELS.map((l) => ({ ...l, days: 0, salary: salaryOf(l) }));
  const level = table.findLast((l) => diamonds >= l.diamonds && micMinutes >= l.hours * 60 && validDays >= l.days) ?? null;
  const next = table.find((l) => l.level === (level?.level ?? 0) + 1) ?? null;
  const salary = level?.salary ?? 0;
  return {
    sheet,
    level: level?.level ?? 0,
    salary, // ₹
    agencyBonus: Math.round(salary * AGENCY_SHARE * 100) / 100, // ₹
    next: next && { level: next.level, diamonds: next.diamonds, minutes: next.hours * 60, days: next.days, salary: next.salary },
  };
}
