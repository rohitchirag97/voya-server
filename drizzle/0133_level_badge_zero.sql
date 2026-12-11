ALTER TABLE "level_badges" DROP CONSTRAINT "level_badge_level";--> statement-breakpoint
ALTER TABLE "level_badges" ADD CONSTRAINT "level_badge_level" CHECK ("level_badges"."level" between 0 and 1000);