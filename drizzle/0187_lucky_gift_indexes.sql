CREATE INDEX "follows_followed" ON "follows" USING btree ("followed_id");--> statement-breakpoint
CREATE INDEX "lucky_gift_sends_room" ON "lucky_gift_sends" USING btree ("room_id","created_at");--> statement-breakpoint
CREATE INDEX "lucky_gift_sends_recipients" ON "lucky_gift_sends" USING gin ("recipient_ids");