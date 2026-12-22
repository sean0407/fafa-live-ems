// Worker 的進入點：API 與頁面在 app.ts，房間物件在 room.ts、shard.ts。
// 分開放是為了讓測試能在一般的 Node 環境載入 app.ts（房間物件只能在 Workers 環境載入）。
import { app } from './app.js';
import { runScheduled } from './scheduled.js';
import type { Env } from './env.js';

export { EventRoom } from './room.js';
export { RoomShard } from './shard.js';

export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
