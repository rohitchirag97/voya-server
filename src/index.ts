import { serve } from "./app";
import { config } from "./config";
import { loadLevels, watchLevels } from "./lib/levels";
import { runCpLoop } from "./services/cp";
import { runMicLoop } from "./services/hostMonth";
import { runRoomRewardLoop } from "./services/roomRewards";
import { purgeUndelivered } from "./services/dmPush";
import { runPresenceSweep } from "./socket";
import { runGreedyLoop } from "./services/greedy";
import { runLudoLoop } from "./services/ludo";
import { runPoolLoop } from "./services/pool";
import { runDrawLoop } from "./services/draw";
import { runMafiaLoop } from "./services/mafia";
import { runKaraokeLoop } from "./services/karaoke";
import { runChessLoop } from "./services/chess";
import { runHornLoop } from "./services/hornClash";
import { runRaceLoop } from "./services/race";
import { runWheelLoop } from "./services/wheel";
import { runCarromLoop } from "./services/carrom";
import { runHiddenIdentities } from "./services/svip";
import { runRocketLoop } from "./services/rocket";
import { runEventLoop } from "./services/events";
import { runTaskAnnouncer } from "./services/tasks";
import { repairBadgeShapes, runItemSweep } from "./services/items";
import { sweepBackgrounds } from "./services/rooms";
import { sweepPockets } from "./services/luckyPocket";
import { sweepLives } from "./services/live";

await loadLevels();
watchLevels();

const server = serve(config.port);
console.log(JSON.stringify({ level: "info", msg: "listening", port: server.port }));
void runGreedyLoop();
void runRocketLoop();
void runLudoLoop();
void runPoolLoop();
void runDrawLoop();
void runMafiaLoop();
void runKaraokeLoop();
void runChessLoop();
runHornLoop();
runRaceLoop();
void runWheelLoop();
void runCarromLoop();
void runHiddenIdentities();
runCpLoop();
runMicLoop();
runRoomRewardLoop(); // Monday: 15% of last week's room gifts to each room owner
runItemSweep(); // prize items and Special IDs that ran out
setInterval(() => sweepBackgrounds().catch((e) => console.error(JSON.stringify({ level: "error", msg: "background-sweep-failed", err: String(e) }))), 60_000); // room backgrounds whose owner lost SVIP or the item
setInterval(() => sweepPockets().catch((e) => console.error(JSON.stringify({ level: "error", msg: "pocket-sweep-failed", err: String(e) }))), 15_000); // lucky pockets past 5 minutes: leftovers back to the sender
setInterval(() => sweepLives().catch((e) => console.error(JSON.stringify({ level: "error", msg: "live-sweep-failed", err: String(e) }))), 15_000); // live streams switched off: end those still running
void repairBadgeShapes().catch((e) => console.error(JSON.stringify({ level: "error", msg: "badge-repair-failed", err: String(e) })));
runEventLoop(); // weekly/monthly events open their next period
runTaskAnnouncer(); // "task done" notes, each only to its own person
runPresenceSweep(); // people still listed in a room with no connection (e.g. dropped across a restart) leave
// Inbox messages no phone picked up within 30 days are deleted (chats live on phones, not here).
setInterval(() => purgeUndelivered().catch(() => {}), 3600_000);
