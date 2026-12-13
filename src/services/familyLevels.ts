import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { familyLevelGrants, familyLevels, familyMembers } from "../db/schema";
import { grantItem, itemLabels } from "./items";

// Family levels: see family_levels in the schema. Points = coins members gifted this India month, since joining.
export type FamilyLevel = typeof familyLevels.$inferSelect;

const monthStart = sql`(date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
const indiaMonth = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7);

export const allLevels = () => db.select().from(familyLevels).orderBy(asc(familyLevels.level));

// The highest step reached (level 1 always: it needs 0 points).
export const levelFor = (points: number, levels: FamilyLevel[]) => levels.filter((l) => l.minPoints <= points).at(-1) ?? levels[0]!;

// Every family's points this month, biggest first (families with none at the end).
const pointsSql = sql`
  select fm.family_id as "familyId", coalesce(sum(gt.coins_debited), 0)::float8 as points
  from family_members fm
  left join gift_transactions gt on gt.sender_id = fm.user_id and gt.created_at >= greatest(fm.joined_at, ${monthStart})
  group by fm.family_id`;

export async function familyPoints(familyId: string) {
  const [r] = (await db.execute<{ points: number }>(sql`select points from (${pointsSql}) t where "familyId" = ${familyId}`)).rows;
  return Number(r?.points ?? 0);
}

// 1 = most points this month. Ties share the better rank.
export async function familyRank(points: number) {
  const [r] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from (${pointsSql}) t where points > ${points}`)).rows;
  return Number(r?.n ?? 0) + 1;
}

// A family's level, the next step (null at the top), its points and rank.
export async function familyStanding(familyId: string) {
  const [levels, points] = await Promise.all([allLevels(), familyPoints(familyId)]);
  const level = levelFor(points, levels);
  return { points, level, next: levels.find((l) => l.level === level.level + 1) ?? null, rank: await familyRank(points) };
}

// This month's top families with their level, for the leaderboard.
export async function familyLeaderboard(limit = 50) {
  const levels = await allLevels();
  const { rows } = await db.execute<{ familyId: string; points: number; name: string; imageUrl: string | null; code: number }>(sql`
    select t."familyId", t.points, f.name, f.image_url as "imageUrl", f.code
    from (${pointsSql}) t join families f on f.id = t."familyId"
    order by t.points desc, f.created_at asc limit ${limit}`);
  return rows.map((r) => {
    const l = levelFor(Number(r.points), levels);
    return { ...r, points: Number(r.points), level: l.level, tier: l.tier, step: l.step, art: l.art };
  });
}

// Member rewards: everyone in the family gets every reached step's rewards, once per person, step and month (also
// people who join later in the month). Called after a member's gift and after someone joins. Never throws.
export async function syncFamilyRewards(familyId: string) {
  try {
    const { level } = await familyStanding(familyId);
    const reached = (await allLevels()).filter((l) => l.level <= level.level && l.rewards.length);
    if (!reached.length) return;
    const members = await db.select({ userId: familyMembers.userId }).from(familyMembers).where(eq(familyMembers.familyId, familyId));
    const month = indiaMonth();
    for (const l of reached)
      for (const m of members) {
        const [fresh] = await db.insert(familyLevelGrants).values({ userId: m.userId, month, level: l.level }).onConflictDoNothing().returning();
        if (fresh) for (const item of l.rewards) await grantItem(m.userId, item, `family-level:${month}:${l.level}`).catch(() => {});
      }
  } catch {
    // a reward problem must never fail a gift or a join
  }
}

// The sender's family, if any: check its rewards after their gift.
export async function afterMemberGift(userId: string) {
  const [m] = await db.select({ familyId: familyMembers.familyId }).from(familyMembers).where(eq(familyMembers.userId, userId)).catch(() => []);
  if (m) await syncFamilyRewards(m.familyId);
}

// Every step with the names and art of its rewards, for the app's level page and the panel.
export async function levelsWithLabels() {
  const levels = await allLevels();
  const all = levels.flatMap((l) => l.rewards);
  const labels = await itemLabels({
    badges: all.flatMap((i) => (i.type === "BADGE" ? [i.id] : [])),
    items: all.flatMap((i) => (i.type === "ITEM" ? [i.id] : [])),
  });
  return { levels, labels };
}
