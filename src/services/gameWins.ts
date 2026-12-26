import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { roomParticipants, users } from "../db/schema";
import { io } from "../io";
import { toSafeError } from "../lib/errors";
import { systemMessage } from "./rooms";

// Wins worth telling people about. A "win" is one payout: a Greedy round's payout, one Rocket cash-out, or one slot or roulette spin.
// Thresholds in coins at ₹1 = 100 coins: ₹300 and ₹5,000.
export const ROOM_NOTICE_MIN = 30_000; // posted in the chat of the room the winner is in, with a button to open that game
export const BIG_WIN_MIN = 500_000; // banner in every room, wherever the winner was

export type GameKey = "jungle" | "galaxy" | "fortune" | "derby" | "food" | "teenpatti" | "lions" | "rocket" | "slot" | "roulette" | "mahjong" | "goat";
export const GAME_TITLES: Record<GameKey, string> = { jungle: "Greedy Jungle", galaxy: "Greedy Galaxy", fortune: "Fortune Wheel", derby: "Derby Racing", food: "Greedy Food", teenpatti: "Teen Patti", lions: "Lion Leopard Tiger", rocket: "Rocket", slot: "Lucky Slots", roulette: "Roulette", mahjong: "Mahjong Tiles", goat: "Goat Dash" };

// Fire-and-forget from the game code: a notice failing must never affect the payout that already happened.
export function announceWin(userId: string, game: GameKey, amount: number) {
  if (amount < ROOM_NOTICE_MIN) return;
  announce(userId, game, amount).catch(toSafeError);
}

async function announce(userId: string, game: GameKey, amount: number) {
  const [u] = await db.select({ displayName: users.displayName, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId));
  const name = u?.displayName ?? "Someone";
  // Rooms the winner is in right now (normally one).
  const inRooms = await db
    .select({ roomId: roomParticipants.roomId })
    .from(roomParticipants)
    .where(and(eq(roomParticipants.userId, userId), isNull(roomParticipants.leftAt)));
  for (const { roomId } of inRooms) {
    await systemMessage(roomId, `${name} won ${amount.toLocaleString("en-IN")} coins in ${GAME_TITLES[game]}`, { kind: "GAME_WIN", userId, game, amount });
  }
  // Every connected app shows it in whatever room it has open; each game has its own banner design, so no title needed.
  if (amount >= BIG_WIN_MIN) io.emit("game:bigwin", { userId, displayName: name, avatarUrl: u?.avatarUrl ?? null, game, amount, at: new Date() });
}
