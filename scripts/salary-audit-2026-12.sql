-- December 2026 salaries, recalculated from the gift, mic and ledger records at that month's rates. Reads only
-- (its temp tables vanish when psql exits). Run: psql -U voya voya < scripts/salary-audit-2026-12.sql
\pset footer off
create temp table ladder as select l, d, round(d * 0.00525) as rupees from unnest(array[15000,43000,74000,120000,170000,220000,300000,450000,590000,730000,880000,1100000,1300000,1400000,1700000,2200000,2900000,3600000,4300000,5700000,7100000,8500000,9900000,11000000,13000000,14000000,22000000,29000000,44000000,52000000]::bigint[]) with ordinality x(d, l);
create temp table led as
  select dl.id, dl.user_id, dl.entry_type, dl.amount, dl.reference_id, coalesce(g.sender_id, lg.sender_id) as sender_id, coalesce(g.from_bag, false) as bag,
    case when dl.entry_type = 'HOST_ROOM_REWARD' then rr.reward_coins * 2 when g.id is not null then floor(g.coins_debited * 0.7)
      when lg.id is not null then ceil(lg.cost * 0.1 / cardinality(lg.recipient_ids) * 0.7) end as should_be,
    row_number() over (partition by dl.user_id, dl.entry_type, dl.reference_id order by dl.id) as copy
  from diamond_ledger dl
  left join gift_transactions g on dl.entry_type = 'HOST_GIFT_RECEIVED' and g.id::text = dl.reference_id and g.recipient_id = dl.user_id and g.status = 'SETTLED'
  left join lucky_gift_sends lg on dl.entry_type = 'HOST_GIFT_RECEIVED' and lg.id::text = dl.reference_id and dl.user_id = any(lg.recipient_ids)
  left join room_rewards rr on dl.entry_type = 'HOST_ROOM_REWARD' and rr.room_id::text || ':' || rr.week::text = dl.reference_id and rr.owner_id = dl.user_id
  where dl.entry_type like 'HOST\_%' and dl.created_at >= '2026-12-01 00:00+05:30' and dl.created_at < '2027-01-01 00:00+05:30';
create temp table host as
  select s.*, a.kind::text as sheet, h.earned, h.converted,
    coalesce((select max(l) from ladder where d <= h.earned and (l > 1 or s.mic_minutes >= 1800)), 0) as lvl
  from salary_lines s join agencies a on a.id = s.agency_id left join host_months h on h.user_id = s.user_id and h.agency_id = s.agency_id and h.month = s.month
  where s.month = '2026-12-01' and s.kind = 'HOST';
create temp table host2 as select h.*, coalesce((select rupees from ladder where l = h.lvl), 0) * 100 as gross from host h;
create temp table src as
  select l.user_id, sum(l.amount) filter (where l.sender_id = l.user_id) as self, sum(l.amount) filter (where l.bag and l.sender_id <> l.user_id) as bag,
    sum(l.amount) filter (where l.sender_id <> l.user_id and not l.bag and s.device_id = r.device_id) as phone, sum(l.amount) filter (where l.entry_type = 'HOST_ROOM_REWARD') as room, sum(l.amount) as total
  from led l join users r on r.id = l.user_id left join users s on s.id = l.sender_id group by l.user_id;

\echo '--- 1. Checks (problems should be 0)'
select * from (
  select 1 as n, 'Host salary higher than the level earned' as check_name, count(*) as problems, coalesce(round(sum(pay_paise - greatest(0, gross - converted * 0.5)) / 100, 2), 0) as extra_rupees from host2 where sheet = 'AUDIO' and pay_paise > greatest(0, gross - converted * 0.5) + 1
  union all select 2, 'Host paid on the live sheet (check by hand)', count(*), coalesce(round(sum(pay_paise) / 100.0, 2), 0) from host2 where sheet = 'LIVE' and pay_paise > 0
  union all select 3, 'Salary diamonds with no record behind them', count(*), 0 from (select user_id, sum(earned) e from host group by 1) h left join src on src.user_id = h.user_id where h.e > coalesce(src.total, 0)
  union all select 4, 'Gift or reward gave too many diamonds, or twice', count(*), 0 from led where should_be is null or amount > should_be or copy > 1
  union all select 5, 'Agency owner bonus above 10%', count(*), coalesce(round(sum(o.pay_paise - t.g * 0.1) / 100, 2), 0) from salary_lines o join (select agency_id, sum(gross) g from host2 group by 1) t on t.agency_id = o.agency_id where o.month = '2026-12-01' and o.kind = 'OWNER' and o.pay_paise > t.g * 0.1 + 1 and not exists (select 1 from host2 x where x.agency_id = o.agency_id and x.sheet = 'LIVE')
  union all select 6, 'Team commission above 3% / 2% / 1%', count(*), coalesce(round(sum(c.pay_paise - c.fair) / 100, 2), 0) from (select s.pay_paise, e.earned / 0.7 * case s.kind when 'BD' then 0.03 when 'ADMIN' then 0.02 else 0.01 end as fair from salary_lines s join (select agency_id, sum(earned) earned from host_months where month = '2026-12-01' group by 1) e on e.agency_id = s.agency_id where s.month = '2026-12-01' and s.kind in ('BD', 'ADMIN', 'SUPER_ADMIN')) c where c.pay_paise > c.fair + 1
  union all select 7, 'Same commission paid to two people', count(*), 0 from (select 1 from salary_lines where month = '2026-12-01' and kind <> 'HOST' group by agency_id, kind having count(*) > 1) x
  union all select 8, 'Cash added is not the same as the sheet', count(*), coalesce(round(sum(x.got - x.due) / 100.0, 2), 0) from (select s.id, case when s.paid_in = 'CASH' then s.pay_paise else 0 end as due, coalesce((select sum(c.amount_paise) from cash_ledger c where c.reference_type = 'SALARY_LINE' and c.reference_id = s.id::text), 0) as got from salary_lines s where s.month = '2026-12-01') x where got <> due
  union all select 9, 'Coins added are not salary + 20%', count(*), coalesce(round(sum(x.got - x.due) / 100.0, 2), 0) from (select s.id, case when s.paid_in = 'COINS' then floor(s.pay_paise * 1.2) else 0 end as due, coalesce((select sum(w.amount) from wallet_ledger w where w.entry_type = 'SALARY' and w.reference_type = 'SALARY_LINE' and w.reference_id = s.id::text), 0) as got from salary_lines s where s.month = '2026-12-01') x where abs(got - due) > 1
  union all select 10, 'Suspended or banned person was paid', count(*), coalesce(round(sum(s.pay_paise) / 100.0, 2), 0) from salary_lines s join users u on u.id = s.user_id where s.month = '2026-12-01' and s.pay_paise > 0 and u.status <> 'ACTIVE'
) c order by n;

\echo '--- 2. What was paid'
select kind, paid_in, count(*) filter (where pay_paise > 0) as people_paid, round(sum(pay_paise) / 100.0, 2) as rupees from salary_lines where month = '2026-12-01' group by 1, 2 order by 1, 2;

\echo '--- 3. Where the salary diamonds came from'
select sum(total) as all_diamonds, coalesce(sum(self), 0) as gifts_to_self, coalesce(sum(phone), 0) as from_same_phone, coalesce(sum(bag), 0) as free_bag_gifts, coalesce(sum(room), 0) as room_rewards from src;

\echo '--- 4. Salary that depends on gifts to self, same-phone accounts or free bag gifts'
select u.public_id, u.display_name, x.lvl as level, round(x.pay_paise / 100.0, 2) as paid_rupees, x.self as to_self, x.phone as same_phone, x.bag as free_bag, round((x.pay_paise - least(x.pay_paise, greatest(0, x.g2 - x.converted * 0.5))) / 100.0, 2) as rupees_from_these
from (select h.*, coalesce(s.self, 0) self, coalesce(s.phone, 0) phone, coalesce(s.bag, 0) bag,
    coalesce((select max(rupees) from ladder where d <= h.earned - coalesce(s.self, 0) - coalesce(s.phone, 0) - coalesce(s.bag, 0) and (l > 1 or h.mic_minutes >= 1800)), 0) * 100 as g2
  from host2 h join src s on s.user_id = h.user_id where h.sheet = 'AUDIO' and h.pay_paise > 0) x join users u on u.id = x.user_id
where x.pay_paise > greatest(0, x.g2 - x.converted * 0.5) + 1 order by 8 desc limit 40;

\echo '--- 5. Team commission that came from room rewards, not gifts'
select round(coalesce(sum(r.room / 0.7 * p.pct), 0) / 100, 2) as rupees from (select h.agency_id, sum(s.room) as room from host h join src s on s.user_id = h.user_id group by 1) r
join (select agency_id, sum(case kind when 'BD' then 0.03 when 'ADMIN' then 0.02 else 0.01 end) as pct from salary_lines where month = '2026-12-01' and kind in ('BD', 'ADMIN', 'SUPER_ADMIN') group by 1) p on p.agency_id = r.agency_id;
