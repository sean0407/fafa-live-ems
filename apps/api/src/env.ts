import type { EventRoom } from './room.js';
import type { RoomShard } from './shard.js';

export interface Env {
  ASSETS: Fetcher;
  EVENT_ROOM: DurableObjectNamespace<EventRoom>;
  ROOM_SHARD: DurableObjectNamespace<RoomShard>;
  HYPERDRIVE: Hyperdrive;
  /** 參加者換連線憑證的次數限制（AC-OPS-08），設定在 wrangler.jsonc 的 ratelimits */
  SESSION_LIMITER: RateLimit;
  /** 沒登入的舞台要配對碼的次數（每個來源、每場活動每分鐘 10 次） */
  PAIR_LIMITER?: RateLimit;
  /** 簽連線憑證用的金鑰（wrangler secret；本機在 .dev.vars） */
  ROOM_SECRET: string;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  /** 部署的 commit（部署腳本用 --var 帶入；本機沒有） */
  BUILD_COMMIT?: string;
}
