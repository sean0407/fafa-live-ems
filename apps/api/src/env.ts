import type { AlertBox } from './alert-box.js';
import type { EventRoom } from './room.js';
import type { RoomShard } from './shard.js';

export interface Env {
  ASSETS: Fetcher;
  EVENT_ROOM: DurableObjectNamespace<EventRoom>;
  ROOM_SHARD: DurableObjectNamespace<RoomShard>;
  /** 系統通知的紀錄與去重（alert-box.ts） */
  ALERT_BOX: DurableObjectNamespace<AlertBox>;
  HYPERDRIVE: Hyperdrive;
  /** 靠近資料庫的那一份（near.ts）。只有前台有；沒有就自己處理 */
  API?: Fetcher;
  /** 這一份就是靠近資料庫的那一份 */
  NEAR_DB?: string;
  /** 同一次部署的兩份有同一個配對碼（每次部署都不同）：對得上才轉 */
  DEPLOY_PAIR?: string;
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
  /** 系統通知要送到哪個聊天服務的 webhook（wrangler secret）。網址就是金鑰：不能進日誌、錯誤紀錄、回應。沒設定就不通知 */
  ALERT_WEBHOOK_URL?: string;
  /** 有新洽詢時寄信用的設定（wrangler secret，JSON，見 inquiry.ts）。有金鑰和收件信箱：不能進日誌、錯誤紀錄、回應。沒設定就不寄 */
  INQUIRY_MAIL?: string;
  /** 正式網域（https://…，結尾不加斜線）。只有從這個網址打開的官網才給搜尋引擎收錄；沒設定就都不收錄 */
  SITE_ORIGIN?: string;
  /** staging 或 production（部署腳本用 --var 帶入）：通知標明是哪個環境 */
  DEPLOY_ENV?: string;
}
