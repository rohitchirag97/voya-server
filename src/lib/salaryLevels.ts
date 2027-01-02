// Host salary levels (the website's /salary page shows the same table). Targets follow the market's 30-level ladder.
// An audio host reaches the highest level whose diamonds they earned this month, and is paid that level's fixed salary
// (MIC.missedShare of it if they miss the level's mic hours): about 50% of the gifts' price at level 1 down to 38% at level 30 (January 2027; a flat 36.75% before).
// Diamonds above the target don't add to it.

// What an early conversion took out of a pool: 2 diamonds = 1 coin, ₹0.005 a diamond on both sheets.
export const CONVERT_RUPEES_PER_DIAMOND = 0.005;
export const AGENCY_SHARE = 0.1; // the owner earns 10% of each host's salary (25% until 2026-12-23)
// The agency owner's team upline (first of each role above them) earns this share of the gift price of every diamond
// their agencies' hosts earned in the month, as cash. Coin sellers never count.
export const TEAM_SHARES = { BD: 0.02, ADMIN: 0.01, SUPER_ADMIN: 0.01 } as const; // 3%, 2%, 1% until January 2027
export const COIN_BONUS = 0.1; // a host who takes their salary as coins gets 10% more (20% until January 2027)
export const AGENCY_MIN_HOSTS = 10; // hosts at level 1+ an agency should have each month (flagged to staff, not enforced)

// Audio mic time since January 2027: shorter stays on a seat don't count, an India day whose stays add up to less than an
// hour counts as nothing, and a day caps at 2 h.
export const MIC = { minSessionMinutes: 20, minMinutesPerDay: 60, maxMinutesPerDay: 120, missedShare: 0.8 };

// [diamonds, mic hours, host salary in ₹]. Hours fall as the level rises; missing them pays MIC.missedShare of the salary.
const TARGETS: [number, number, number][] = [
  [15_000, 30, 105], [43_000, 29, 305], [74_000, 27, 530], [120_000, 26, 805], [170_000, 25, 1_140], [220_000, 23, 1_410],
  [300_000, 22, 1_930], [450_000, 21, 2_890], [590_000, 19, 3_790], [730_000, 18, 4_690], [880_000, 17, 5_280], [1_100_000, 16, 6_600],
  [1_300_000, 14, 7_800], [1_400_000, 13, 8_400], [1_700_000, 12, 10_200], [2_200_000, 10, 13_200], [2_900_000, 9, 17_400], [3_600_000, 8, 20_600],
  [4_300_000, 6, 24_600], [5_700_000, 5, 32_600], [7_100_000, 0, 40_600], [8_500_000, 0, 48_600], [9_900_000, 0, 56_600], [11_000_000, 0, 62_900],
  [13_000_000, 0, 74_300], [14_000_000, 0, 80_000], [22_000_000, 0, 119_400], [29_000_000, 0, 157_400], [44_000_000, 0, 238_900], [52_000_000, 0, 282_300],
];
export const LEVELS = TARGETS.map(([diamonds, hours, salary], i) => ({ level: i + 1, diamonds, hours, salary }));

// ---------- Live agencies (LIVE_SALARY_SHEET.md) ----------
// Host 58.8% of gift value (₹0.0084 a diamond; +5% on 2026-12-23) + agency 10% of that. 20 levels: L1 ₹8,400, each
// level +30%; diamond targets stay where they were set at ₹0.008 a diamond (L1 ₹8,000, +30% a level, to ₹100).
// L1–L4 also need live hours and valid days (a day with an hour live) this month, fewer as the level rises; L5+ need
// none. Only live-stream gifts count.
export type Sheet = "AUDIO" | "LIVE";
export const LIVE_RUPEES_PER_DIAMOND = 0.0084;
export const LIVE_VALID_DAY_MINUTES = 60;
export const LIVE_MIN_SESSION_MINUTES = 30; // 10 until January 2027; only time with the camera on is recorded (hostMonth.ts)
const liveActivity = (l: number): [number, number] => ([[40, 20], [30, 15], [20, 10], [10, 5]][l - 1] ?? [0, 0]) as [number, number];
export const LIVE_LEVELS = Array.from({ length: 20 }, (_, i) => {
  const diamonds = Math.round((Math.round((8000 * 1.3 ** i) / 100) * 100) / 0.008);
  const [hours, days] = liveActivity(i + 1);
  return { level: i + 1, diamonds, hours, days, salary: Math.round(diamonds * LIVE_RUPEES_PER_DIAMOND) };
});

// Coins for a salary paid as coins (₹0.01 a coin, plus the bonus).
export const salaryCoins = (paise: number) => Math.floor(paise * (1 + COIN_BONUS));

// Everything the app and the website's /salary page show about levels. This file is the only copy of these numbers.
export const levelTable = () => ({
  levels: LEVELS,
  mic: MIC,
  agencyShare: AGENCY_SHARE,
  teamShares: TEAM_SHARES,
  coinBonus: COIN_BONUS,
  agencyMinHosts: AGENCY_MIN_HOSTS,
  rupeesPerDiamond: CONVERT_RUPEES_PER_DIAMOND, // early conversions; the salaries are in levels
  live: { levels: LIVE_LEVELS, rupeesPerDiamond: LIVE_RUPEES_PER_DIAMOND, validDayMinutes: LIVE_VALID_DAY_MINUTES, minSessionMinutes: LIVE_MIN_SESSION_MINUTES },
});

// Where a host stands this month: level reached, its salary, and what the next level still needs.
// micMinutes: mic time (audio) or live time (live). validDays: live only.
export function standing(diamonds: number, micMinutes: number, sheet: Sheet = "AUDIO", validDays = 0) {
  const table = sheet === "LIVE" ? LIVE_LEVELS : LEVELS.map((l) => ({ ...l, days: 0 }));
  const byDiamonds = table.findLast((l) => diamonds >= l.diamonds) ?? null;
  const inFull = table.findLast((l) => diamonds >= l.diamonds && micMinutes >= l.hours * 60 && validDays >= l.days) ?? null;
  const level = sheet === "LIVE" ? inFull : byDiamonds; // live: no hours or days, no level
  const salary = !level ? 0 : level === inFull ? level.salary : Math.round(level.salary * MIC.missedShare * 100) / 100;
  // With a level's diamonds but not its hours, that level in full is the nearest target (higher ones need fewer hours).
  const next = table.find((l) => l.level === Math.max((inFull?.level ?? 0) + 1, byDiamonds?.level ?? 0)) ?? null;
  return {
    sheet,
    level: level?.level ?? 0,
    salary, // ₹
    agencyBonus: Math.round(salary * AGENCY_SHARE * 100) / 100, // ₹
    next: next && { level: next.level, diamonds: next.diamonds, minutes: next.hours * 60, days: next.days, salary: next.salary },
  };
}
