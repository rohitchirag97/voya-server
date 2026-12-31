import { Socket } from "socket.io";
import { config } from "./config";
import type { User } from "./db/schema";
import { schemas } from "./http";
import { io, isOnline, roomChannel, userChannel } from "./io";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "./db";
import { roomParticipants, rooms as roomsTable, users } from "./db/schema";
import { toSafeError } from "./lib/errors";
import { authenticate, loadUser } from "./services/auth";
import * as chat from "./services/chat";
import * as gifts from "./services/gifts";
import * as greedy from "./services/greedy";
import * as instantGame from "./services/instantGame";
import * as ludo from "./services/ludo";
import * as pool from "./services/pool";
import * as poolCues from "./services/poolCues";
import { z } from "zod";
import * as draw from "./services/draw";
import * as mafia from "./services/mafia";
import * as karaoke from "./services/karaoke";
import * as chess from "./services/chess";
import * as wheel from "./services/wheel";
import * as carrom from "./services/carrom";
import * as rocket from "./services/rocket";
import { assertCanPlay } from "./services/flags";
import * as roulette from "./services/roulette";
import * as slots from "./services/slots";
import * as mahjong from "./services/mahjong";
import * as goat from "./services/goatDash";
import * as horn from "./services/hornClash";
import * as race from "./services/race";
import * as rooms from "./services/rooms";
import { closeEmptyRooms } from "./services/afterLeave";
import { hiddenIdentities } from "./services/svip";
import { maskIdentity } from "./lib/mystery";

// Grace timers live in memory; runPresenceSweep below catches whatever a restart made them forget. shortcut: one server process only (fetchSockets sees this process), add a socket.io adapter before scaling out.
const graceTimers = new Map<string, Timer>();
const graceKey = (roomId: string, userId: string) => `${roomId}:${userId}`;

// "Last seen": stamped when someone's app connects and when it goes away. Fire-and-forget.
const seen = (userId: string) => void db.update(users).set({ lastSeenAt: new Date() }).where(eq(users.id, userId)).catch(toSafeError);

function cancelGrace(roomId: string, userId: string) {
  clearTimeout(graceTimers.get(graceKey(roomId, userId)));
  graceTimers.delete(graceKey(roomId, userId));
}

// Why the connection ended, from socket.io: the app closing its connection (swiped away, killed, or the room screen
// leaving) ends with a clean close, so that person is gone and their seat frees at once; a timeout or transport error
// is usually bad network (tunnel, lift), so they get 30s to come back and keep their seat. Anyone let go who comes
// back (e.g. after switching networks) rejoins and is announced again.
const closedOnPurpose = (reason: string) => reason === "transport close" || reason === "client namespace disconnect" || reason === "server namespace disconnect";

async function onDropped(roomId: string, userId: string, socketId: string, reason: string) {
  const others = (await io.in(roomChannel(roomId)).fetchSockets()).some((s) => s.data.userId === userId && s.id !== socketId);
  if (others) return;
  await rooms.setPresence(roomId, userId, "DISCONNECTED");
  cancelGrace(roomId, userId);
  graceTimers.set(
    graceKey(roomId, userId),
    setTimeout(async () => {
      graceTimers.delete(graceKey(roomId, userId));
      try {
        await rooms.leaveRoom(await loadUser(userId), roomId);
      } catch (e) {
        toSafeError(e);
      }
    }, closedOnPurpose(reason) ? Math.min(config.seatQuickGraceMs, config.seatGraceMs) : config.seatGraceMs),
  );
}

// Safety net for the in-memory grace timers: a restart (every deploy) forgets them, so anyone who dropped around then
// stayed listed in the room for good. Every minute, whoever is still listed but has had no connection to that room
// for a full grace period (two sweeps in a row) leaves, exactly as the timer would have done.
const missingSince = new Map<string, number>();
export function runPresenceSweep(ms = 60_000) {
  const sweep = async () => {
    const listed = await db
      .select({ roomId: roomParticipants.roomId, userId: roomParticipants.userId })
      .from(roomParticipants)
      .innerJoin(roomsTable, eq(roomsTable.id, roomParticipants.roomId))
      .where(and(isNull(roomParticipants.leftAt), eq(roomsTable.status, "LIVE")));
    const here = new Set<string>();
    for (const roomId of new Set(listed.map((r) => r.roomId)))
      for (const s of await io.in(roomChannel(roomId)).fetchSockets()) here.add(graceKey(roomId, s.data.userId));
    const now = Date.now();
    const stillMissing = new Set<string>();
    for (const { roomId, userId } of listed) {
      const k = graceKey(roomId, userId);
      if (here.has(k) || graceTimers.has(k)) continue; // connected, or a grace timer will handle it
      stillMissing.add(k);
      const since = missingSince.get(k) ?? now;
      missingSince.set(k, since);
      if (now - since < Math.max(config.seatGraceMs, ms)) continue;
      missingSince.delete(k);
      await rooms.leaveRoom(await loadUser(userId), roomId).catch(toSafeError);
    }
    for (const k of missingSince.keys()) if (!stillMissing.has(k)) missingSince.delete(k);
    await closeEmptyRooms();
  };
  return setInterval(() => sweep().catch(toSafeError), ms);
}

io.use(async (socket, next) => {
  try {
    const a = await authenticate(socket.handshake.auth?.token);
    socket.data.userId = a.user.id;
    socket.data.sessionId = a.sessionId; // a sign-in on another phone disconnects this one (services/auth.ts)
    next();
  } catch {
    next(new Error("UNAUTHORIZED"));
  }
});

// Hide my identity: every event the server sends goes through maskIdentity (lib/mystery.ts). Broadcasts have no
// single viewer, so hidden people see themselves as a Mystery User there too.
for (const proto of [Object.getPrototypeOf(io.to("_")), Socket.prototype]) {
  const emit = proto.emit;
  proto.emit = function (event: string, ...args: unknown[]) {
    return emit.call(this, event, ...(hiddenIdentities.size ? args.map((a) => maskIdentity(a, hiddenIdentities, null)) : args));
  };
}

io.on("connection", (socket: Socket) => {
  const userId: string = socket.data.userId;
  socket.join(userChannel(userId));
  seen(userId);

  // Every mutation acks { ok, data } or { ok:false, error }; without an ack the error goes out as room:error.
  const handle = (event: string, fn: (user: User, payload: any) => Promise<unknown>) =>
    socket.on(event, async (payload, ack) => {
      try {
        const data = await fn(await loadUser(userId), payload ?? {});
        if (typeof ack === "function") ack({ ok: true, data: maskIdentity(data, hiddenIdentities, null) });
      } catch (e) {
        const { code, message } = toSafeError(e);
        if (typeof ack === "function") ack({ ok: false, error: { code, message } });
        else socket.emit("room:error", { event, code, message });
      }
    });

  const id = (p: any) => schemas.uuid.parse(p.roomId);
  const inRoom = (roomId: string) => socket.rooms.has(roomChannel(roomId));

  handle("room:join", async (user, p) => {
    const roomId = id(p);
    await rooms.assertMember(roomId, user.id); // REST /join first; this only attaches the realtime channel
    socket.join(roomChannel(roomId));
    cancelGrace(roomId, user.id);
    // Back after a dropped connection (bad network, switching networks): announce them again.
    if (await rooms.setPresence(roomId, user.id, "CONNECTED")) await rooms.announceEntry(roomId, user);
    return rooms.getSnapshot(roomId);
  });

  handle("room:chat:send", (user, p) => chat.sendChat(user, id(p), schemas.chat.parse(p)));
  handle("room:emote", (user, p) => chat.sendEmote(user, id(p), chat.emoteSchema.parse(p)));
  handle("room:seat:claim", (user, p) => rooms.claimSeat(user, id(p), schemas.seatIndex.parse(p.seatIndex), { cameraOff: p.cameraOff === true }));
  handle("room:seat:release", (user, p) => rooms.releaseSeat(user, id(p), schemas.seatIndex.parse(p.seatIndex)));
  handle("room:seat:accept", (user, p) => rooms.claimSeat(user, id(p), schemas.seatIndex.parse(p.seatIndex), { invited: true, cameraOff: p.cameraOff === true }));
  handle("room:gift:send", (user, p) => gifts.sendGift(user, id(p), schemas.gift.parse(p), p.idempotencyKey));
  handle("room:gift:send-all", (user, p) => gifts.sendGiftToAllSeated(user, id(p), schemas.giftAll.parse(p), p.idempotencyKey));

  // Greedy mini-game: one global round shared by every room.
  // A socket follows one game at a time; the round id in a bet already says which game it is for.
  // Round-trip check for the games' ping display: no database, no user load. The ack is the last argument, payload or not.
  socket.on("game:ping", (...args: unknown[]) => {
    const ack = args.at(-1);
    if (typeof ack === "function") ack(1);
  });
  // The coin games sit behind one admin-panel switch (Feature switches > Games): while it's off nobody can open them or bet. Cash-outs of bets already
  // placed still go through, so turning a game off mid-round never costs anyone their coins.
  handle("greedy:join", async (user, p) => {
    await assertCanPlay(user);
    const game = greedy.gameSchema.parse(p.game);
    for (const g of Object.keys(greedy.GAMES) as greedy.Game[]) socket.leave(greedy.channel(g));
    socket.join(greedy.channel(game));
    return greedy.getState(user.id, game);
  });
  handle("greedy:bet", async (user, p) => (await assertCanPlay(user), greedy.placeBet(user, greedy.betSchema.parse(p))));
  handle("greedy:today", (user, p) => greedy.todayLeaderboard(user.id, greedy.gameSchema.parse(p.game), greedy.periodSchema.parse(p.period)));
  handle("greedy:history", async (_user, p) => {
    const q = greedy.historySchema.parse(p);
    return greedy.history(q.before, 50, q.game);
  });

  // Ludo (rooms in Ludo mode). Watching needs only room membership; the board page then follows the ludo channel.
  handle("ludo:watch", async (user, p) => {
    const roomId = id(p);
    const state = await ludo.watch(user, roomId);
    socket.join(ludo.channel(roomId));
    return state;
  });
  handle("ludo:join", (user, p) => ludo.join(user, id(p), p.color === undefined ? undefined : ludo.colorSchema.parse(p.color)));
  handle("ludo:leave", (user, p) => ludo.leaveLobby(user, id(p)));
  handle("ludo:remove", (user, p) => ludo.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("ludo:start", (user, p) => ludo.start(user, id(p)));
  handle("ludo:options", (user, p) => ludo.setOptions(user, id(p), ludo.optionsSchema.parse(p.options)));
  handle("ludo:discover", (user, p) => ludo.discover(user, id(p)));
  handle("ludo:roll", (user, p) => ludo.rollDice(user, id(p)));
  handle("ludo:move", (user, p) => ludo.moveToken(user, id(p), ludo.tokenSchema.parse(p.token)));

  // 8 Ball Pool (rooms in Pool mode), same shape as Ludo. The server simulates every shot; aim is only relayed.
  handle("pool:watch", async (user, p) => {
    const roomId = id(p);
    const state = await pool.watch(user, roomId);
    socket.join(pool.channel(roomId));
    return state;
  });
  handle("pool:join", (user, p) => pool.join(user, id(p)));
  handle("pool:leave", (user, p) => pool.leave(user, id(p)));
  handle("pool:remove", (user, p) => pool.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("pool:start", (user, p) => pool.start(user, id(p)));
  handle("pool:aim", (user, p) => pool.aim(user, id(p), pool.aimSchema.parse(p)));
  handle("pool:shoot", (user, p) => pool.shoot(user, id(p), pool.shotSchema.parse(p)));
  handle("pool:cues", (user) => poolCues.listCues(user.id));
  handle("pool:buyCue", (user, p) => poolCues.buyCue(user, z.string().max(40).parse(p.cueId)));
  handle("pool:useCue", (user, p) => poolCues.useCue(user, z.string().max(40).parse(p.cueId)));

  // Draw & Guess (rooms in Draw mode), same shape again. Guesses are room chat; only the drawer sends strokes.
  handle("draw:watch", async (user, p) => {
    const roomId = id(p);
    const state = await draw.watch(user, roomId);
    socket.join(draw.channel(roomId));
    return state;
  });
  handle("draw:join", (user, p) => draw.join(user, id(p)));
  handle("draw:leave", (user, p) => draw.leave(user, id(p)));
  handle("draw:remove", (user, p) => draw.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("draw:start", (user, p) => draw.start(user, id(p)));
  handle("draw:word", (user, p) => draw.myWord(user, id(p)));
  handle("draw:choose", (user, p) => draw.chooseWord(user, id(p), draw.chooseSchema.parse(p).word));
  handle("draw:stroke", (user, p) => draw.stroke(user, id(p), draw.strokeSchema.parse(p)));
  handle("draw:clear", (user, p) => draw.clear(user, id(p)));
  handle("draw:guess", (user, p) => draw.guessWord(user, id(p), draw.guessSchema.parse(p).text));

  // Mafia (rooms in Mafia mode), same shape again. The channel is public; each page asks for its own secrets.
  handle("mafia:watch", async (user, p) => {
    const roomId = id(p);
    const state = await mafia.watch(user, roomId);
    socket.join(mafia.channel(roomId));
    return state;
  });
  handle("mafia:me", (user, p) => mafia.me(user, id(p)));
  handle("mafia:join", (user, p) => mafia.join(user, id(p)));
  handle("mafia:leave", (user, p) => mafia.leave(user, id(p)));
  handle("mafia:remove", (user, p) => mafia.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("mafia:start", (user, p) => mafia.start(user, id(p)));
  handle("mafia:act", (user, p) => mafia.act(user, id(p), mafia.targetSchema.parse(p).target));
  handle("mafia:vote", (user, p) => mafia.vote(user, id(p), mafia.targetSchema.parse(p).target));
  handle("mafia:hurry", (user, p) => mafia.hurry(user, id(p)));

  // Karaoke (rooms in Karaoke mode): the state goes to the whole room channel, so there's nothing to watch.
  handle("karaoke:queue", (user, p) => karaoke.queueSong(user, id(p), schemas.uuid.parse(p.songId), p.duet === true));
  handle("karaoke:join-duet", (user, p) => karaoke.joinDuet(user, id(p), karaoke.entrySchema.parse(p).entryId));
  handle("karaoke:leave-duet", (user, p) => karaoke.leaveDuet(user, id(p), karaoke.entrySchema.parse(p).entryId));
  handle("karaoke:started", (user, p) => karaoke.started(user, id(p), karaoke.entrySchema.parse(p).entryId));
  handle("karaoke:finish", (user, p) => karaoke.finish(user, id(p), karaoke.entrySchema.parse(p).entryId));
  handle("karaoke:play-next", (user, p) => karaoke.playNext(user, id(p), karaoke.entrySchema.parse(p).entryId));
  handle("karaoke:remove", (user, p) => karaoke.remove(user, id(p), karaoke.entrySchema.parse(p).entryId));
  // Chess (rooms in Chess mode), shaped like Pool: watch the channel, join, start, move.
  handle("chess:watch", async (user, p) => {
    const roomId = id(p);
    const state = await chess.watch(user, roomId);
    socket.join(chess.channel(roomId));
    return state;
  });
  handle("chess:join", (user, p) => chess.join(user, id(p)));
  handle("chess:leave", (user, p) => chess.leave(user, id(p)));
  handle("chess:remove", (user, p) => chess.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("chess:start", (user, p) => chess.start(user, id(p)));
  handle("chess:move", (user, p) => chess.move(user, id(p), chess.moveSchema.parse(p)));
  handle("chess:draw", (user, p) => chess.draw(user, id(p)));
  // Wheel (rooms in Wheel mode): an elimination round people pay into. Joining needs the Games switch on.
  handle("wheel:watch", async (user, p) => {
    const roomId = id(p);
    const state = await wheel.watch(user, roomId);
    socket.join(wheel.channel(roomId));
    return state;
  });
  handle("wheel:open", (user, p) => wheel.openRound(user, id(p), wheel.feeSchema.parse(p).fee));
  handle("wheel:join", (user, p) => wheel.join(user, id(p)));
  handle("wheel:leave", (user, p) => wheel.leave(user, id(p)));
  handle("wheel:spin", (user, p) => wheel.spin(user, id(p)));
  handle("wheel:cancel", (user, p) => wheel.cancel(user, id(p)));
  // Carrom (rooms in Carrom mode), shaped like Pool: the server simulates every shot; aim is only relayed.
  handle("carrom:watch", async (user, p) => {
    const roomId = id(p);
    const state = await carrom.watch(user, roomId);
    socket.join(carrom.channel(roomId));
    return state;
  });
  handle("carrom:join", (user, p) => carrom.join(user, id(p)));
  handle("carrom:leave", (user, p) => carrom.leave(user, id(p)));
  handle("carrom:remove", (user, p) => carrom.removeFromLobby(user, id(p), schemas.uuid.parse(p.userId)));
  handle("carrom:start", (user, p) => carrom.start(user, id(p)));
  handle("carrom:aim", (user, p) => carrom.aim(user, id(p), carrom.aimSchema.parse(p)));
  handle("carrom:shoot", (user, p) => carrom.shoot(user, id(p), carrom.shotSchema.parse(p)));
  handle("karaoke:clap", (user, p) => karaoke.clap(user, id(p), karaoke.clapSchema.parse(p)));
  handle("karaoke:progress", (user, p) => karaoke.progress(user, id(p), karaoke.progressSchema.parse(p)));

  // Rocket (crash) game: one global round at a time.
  handle("rocket:join", async (user) => {
    await assertCanPlay(user);
    socket.join(rocket.CHANNEL);
    return rocket.getState(user.id);
  });
  handle("rocket:bet", async (user, p) => (await assertCanPlay(user), rocket.placeBet(user, rocket.betSchema.parse(p))));
  handle("rocket:cashout", (user, p) => rocket.cashOut(user, rocket.cashOutSchema.parse(p)));
  handle("rocket:today", (user) => rocket.todayLeaderboard(user.id));
  handle("rocket:history", async (_user, p) => rocket.history(rocket.historySchema.parse(p).before));
  // Slots: every spin is played alone and settled at once.
  handle("slot:join", async (user) => (await assertCanPlay(user), slots.getState(user.id)));
  handle("slot:spin", async (user, p) => (await assertCanPlay(user), slots.spin(user, slots.spinSchema.parse(p))));
  handle("mahjong:join", async (user) => (await assertCanPlay(user), mahjong.getState(user.id)));
  handle("mahjong:spin", async (user, p) => (await assertCanPlay(user), mahjong.spin(user, mahjong.spinSchema.parse(p))));
  // Goat Dash: start (bet + first hop), step, cash out. An open run can always be finished, even if games get switched off.
  handle("goat:join", async (user) => (await assertCanPlay(user), goat.getState(user.id)));
  handle("goat:start", async (user, p) => (await assertCanPlay(user), goat.start(user, goat.startSchema.parse(p))));
  handle("goat:step", (user, p) => goat.step(user, goat.stepSchema.parse(p)));
  handle("goat:cash", (user, p) => goat.cashOut(user, goat.cashSchema.parse(p)));

  // Horn Clash (free team game in rooms): a match is keyed by its room id.
  handle("horn:watch", async (user, p) => {
    const { key } = horn.keySchema.parse(p);
    const r = await horn.watch(user, key);
    socket.join(horn.channel(key));
    return r;
  });
  handle("horn:join", (user, p) => {
    const { side, leader } = horn.joinSchema.parse(p);
    return horn.join(user, id(p), side, leader);
  });
  handle("horn:leave", (user, p) => horn.leave(user, id(p)));
  handle("horn:start", (user, p) => horn.start(user, id(p)));
  handle("horn:send", async (user, p) => horn.send(user, horn.sendSchema.parse(p)));
  handle("horn:swap", async (user, p) => horn.swap(user, horn.swapSchema.parse(p)));
  // Voya Racers (free car race in rooms): a race is keyed by its room id. The garage is per person.
  handle("race:watch", async (user, p) => {
    const { key } = race.keySchema.parse(p);
    const r = await race.watch(user, key);
    socket.join(race.channel(key));
    return r;
  });
  handle("race:join", (user, p) => race.join(user, id(p)));
  handle("race:leave", (user, p) => race.leave(user, id(p)));
  handle("race:start", (user, p) => race.start(user, id(p)));
  handle("race:input", async (user, p) => race.input(user, race.inputSchema.parse(p)));
  handle("race:garage", (user) => race.garage(user.id));
  handle("race:buy", (user, p) => race.buyCar(user, race.buySchema.parse(p)));
  handle("race:upgrade", (user, p) => race.upgrade(user, race.upgradeSchema.parse(p)));
  handle("race:pick", (user, p) => race.pick(user, race.pickSchema.parse(p)));
  // Roulette: same, one spin at a time.
  handle("roulette:join", async (user) => (await assertCanPlay(user), roulette.getState(user.id)));
  handle("roulette:spin", async (user, p) => (await assertCanPlay(user), roulette.spin(user, roulette.spinSchema.parse(p))));
  // Top winners of Lucky Slots, Roulette or Mahjong Tiles, today or this month.
  handle("instant:winners", (user, p) => instantGame.winners(user.id, instantGame.winnersSchema.parse(p)));

  socket.on("room:typing", (p) => {
    const roomId = typeof p?.roomId === "string" ? p.roomId : "";
    if (inRoom(roomId) && chat.typingAllowed(userId)) socket.to(roomChannel(roomId)).emit("room:typing", { roomId, userId });
  });

  // Their last connection closed: that's when they were last seen.
  socket.on("disconnect", () => {
    if (!isOnline(userId)) seen(userId);
  });

  socket.on("disconnecting", (reason) => {
    for (const ch of socket.rooms) {
      if (ch.startsWith("room:")) onDropped(ch.slice(5), userId, socket.id, reason).catch(toSafeError);
    }
  });
});