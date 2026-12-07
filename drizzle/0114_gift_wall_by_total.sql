-- Gift Wall now goes to whoever has sent the most of a gift to that person, all sends added up (it was the last sender).
-- One-time pass so existing walls follow the new rule: each gift goes to its top total; a tie keeps the current holder.
WITH totals AS (
  SELECT t.recipient_id, t.gift_id, t.sender_id, sum(t.quantity) AS n
  FROM gift_transactions t
  JOIN gift_lightups l ON l.recipient_id = t.recipient_id AND l.gift_id = t.gift_id
  WHERE t.status = 'SETTLED' AND t.sender_id <> t.recipient_id
  GROUP BY t.recipient_id, t.gift_id, t.sender_id
), best AS (
  SELECT DISTINCT ON (t.recipient_id, t.gift_id) t.recipient_id, t.gift_id, t.sender_id
  FROM totals t
  JOIN gift_lightups l ON l.recipient_id = t.recipient_id AND l.gift_id = t.gift_id
  ORDER BY t.recipient_id, t.gift_id, t.n DESC, (t.sender_id = l.sender_id) DESC
)
UPDATE gift_lightups l
SET sender_id = b.sender_id, created_at = now()
FROM best b
WHERE l.recipient_id = b.recipient_id AND l.gift_id = b.gift_id AND l.sender_id <> b.sender_id;
