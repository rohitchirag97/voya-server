// December 2026: tells each host whose salary diamonds left their wallet on 1 January where they went, as a private
// message from the Recharge Notification account (phones collect it when the app is next opened). Preview by default;
// SEND=yes sends, once only: app_settings keeps a marker, because delivered messages are deleted from the server.
// Run from /opt/voya-server: $DC exec -T api bun run - < scripts/salary-messages-2026-12.ts
import { sql } from "drizzle-orm";
const { db } = await import(`${process.cwd()}/src/db`);
const { rechargeBot } = await import(`${process.cwd()}/src/services/dmPush`);

const MARK = "salary-messages-2026-12";
const n = (x: number) => Math.round(x).toLocaleString("en-IN");
const rs = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const time = (m: number) => `${Math.floor(m / 60)} hours ${m % 60} minutes`;

type Host = { agency: string; live: boolean; level: number; earned: number; closed: number; mic: number; pay: number; paidIn: string; coins: number };
type Row = { id: string; public_id: number; hosts: Host[]; ordinary: number; january: number; extra: number; cash: number };

function reason(h: Host) {
  const got = `You had ${n(h.earned)} diamonds`;
  if (h.level > 0 && h.paidIn === "COINS") return `You reached level ${h.level}. You chose to take your salary as coins, so ${n(h.coins)} coins were added to your wallet.`;
  if (h.level > 0 && h.pay > 0) return `You reached level ${h.level}. Your salary of ${rs(h.pay)} was added to Cash earnings in your Wallet.`;
  if (h.level > 0) return `You reached level ${h.level}, but you had already converted diamonds worth the full salary into coins.`;
  if (h.live) return `${got}, but the December targets for live level 1 were not completed, so there was no salary.`;
  const need = "December level 1 needed 15,000 diamonds and 30 mic hours.";
  return h.earned < 15_000 ? `${need} ${got}, so level 1 was not reached and there was no salary.` : `${need} ${got}, but only ${time(h.mic)} of counted mic time, so there was no salary.`;
}

function message(r: Row) {
  const many = r.hosts.length > 1;
  const closed = r.hosts.reduce((s, h) => s + h.closed, 0);
  const coins = Math.floor(r.ordinary / 2);
  const parts = [
    "Hi! Here is what happened to your December diamonds. Nothing is missing from your wallet.",
    `${n(closed)} diamonds were your December salary diamonds. They left your wallet on 1 January, when December salaries were calculated.`,
    ...r.hosts.map((h) => (many ? `${h.agency}: ` : "") + reason(h)),
  ];
  if (coins > 0) parts.push(`Your other ${n(r.ordinary)} diamonds are safe. They were not earned as an agency host, so they don't count towards salary, but you can convert them to ${n(coins)} coins anytime in your Wallet.`);
  if (r.january > 0) parts.push(`You also have ${n(r.january)} January salary diamonds. They count towards your January salary.`);
  if (r.extra > 0) parts.push(`Your December agency bonus and team commission of ${rs(r.extra)} was added to Cash earnings.`);
  if (r.cash > 0) parts.push(r.cash < 50_000 ? "You can withdraw once your Cash earnings reach ₹500." : "You can withdraw your Cash earnings from your Wallet.");
  if (r.hosts.some((h) => !h.live && !h.level)) parts.push("From January, if you reach a level but don't complete the mic hours, you still get 80% of that level's salary.");
  return parts.join("\n\n");
}

const { rows } = (await db.execute(sql`
  select u.id, u.public_id,
    json_agg(json_build_object('agency', a.name, 'live', a.kind = 'LIVE', 'level', l.level, 'earned', h.earned, 'closed', h.earned - h.converted, 'mic', l.mic_minutes, 'pay', l.pay_paise, 'paidIn', l.paid_in,
      'coins', coalesce((select sum(w.amount) from wallet_ledger w where w.user_id = u.id and w.entry_type = 'SALARY' and w.reference_type = 'SALARY_LINE' and w.reference_id = l.id::text), 0)) order by h.earned desc) as hosts,
    coalesce((select d.balance from diamond_accounts d where d.user_id = u.id), 0)::float8 as ordinary,
    coalesce((select sum(p.earned - p.converted) from host_months p where p.user_id = u.id and p.settled_at is null), 0)::float8 as january,
    coalesce((select sum(x.pay_paise) from salary_lines x where x.user_id = u.id and x.month = l.month and x.kind <> 'HOST'), 0)::float8 as extra,
    coalesce((select c.balance_paise from cash_accounts c where c.user_id = u.id), 0)::float8 as cash
  from salary_lines l join users u on u.id = l.user_id join agencies a on a.id = l.agency_id
  join host_months h on h.user_id = l.user_id and h.agency_id = l.agency_id and h.month = l.month
  where l.month = '2026-12-01' and l.kind = 'HOST' and h.settled_at is not null and h.earned > h.converted and u.status = 'ACTIVE'
  group by u.id, u.public_id, l.month order by sum(h.earned - h.converted) desc`)) as { rows: Row[] };

const has = (f: (h: Host) => boolean) => rows.filter((r) => r.hosts.some(f)).length;
console.log(`People: ${rows.length}. Paid in cash: ${has((h) => h.pay > 0 && h.paidIn === "CASH")}, paid in coins: ${has((h) => h.paidIn === "COINS")}, no salary because of diamonds: ${has((h) => !h.level && !h.live && h.earned < 15_000)}, no salary because of mic hours: ${has((h) => !h.level && !h.live && h.earned >= 15_000)}`);
// A reason the records contradict must not go out.
const odd = rows.filter((r) => r.hosts.some((h) => !h.level && !h.live && h.earned >= 15_000 && h.mic >= 1800));
if (odd.length) {
  console.log("STOPPED, nothing sent. These reached both targets but got no level:", odd.map((r) => r.public_id).join(", "));
  process.exit(1);
}
if (process.env.SEND !== "yes") {
  // One example of each kind, and the user from the first complaint.
  const kinds = new Map<string, Row>();
  for (const r of rows) for (const h of r.hosts) { const k = h.level ? h.paidIn : h.live ? "live" : h.earned < 15_000 ? "diamonds" : "mic"; if (!kinds.has(k)) kinds.set(k, r); }
  for (const r of new Set([...rows.filter((x) => Number(x.public_id) === 630000869), ...kinds.values()])) console.log(`\n===== ${r.public_id}\n${message(r)}`);
  console.log("\nPREVIEW ONLY: nothing was sent.");
  process.exit(0);
}
if (!rows.length) { console.log("NOT SENT: nobody to message."); process.exit(1); }
const bot = await rechargeBot();
await db.transaction(async (tx: typeof db) => {
  const mark = await tx.execute(sql`insert into app_settings (key, value) values (${MARK}, ${JSON.stringify({ people: rows.length })}::jsonb) on conflict do nothing returning key`);
  if (!mark.rows.length) throw new Error("Already sent before. Nothing was sent again.");
  for (const r of rows) await tx.execute(sql`insert into direct_messages (sender_id, recipient_id, body) values (${bot.id}, ${r.id}, ${message(r)})`);
}).catch((e: Error) => { console.log("NOT SENT:", e.message); process.exit(1); });
console.log(`SENT to ${rows.length} people.`);
process.exit(0);
