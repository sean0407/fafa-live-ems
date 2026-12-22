import { DurableObject } from 'cloudflare:workers';
import type { AlertState, Report } from './alert-rules.js';
import { AlertDesk } from './alert-desk.js';
import type { Env } from './env.js';

const KEY = 'alerts';

/**
 * 系統通知的紀錄放在這裡（全系統一個），不放資料庫：資料庫掛掉正是最需要通知的時候，去重不能靠它。
 * 不用 Workers Cache：每個機房各有一份、隨時會被清掉，排程換機房跑就會重複送。
 * 代價是這個物件自己連不上時送不出通知（那時各場的房間也連不上），只會記一筆錯誤紀錄。
 */
export class AlertBox extends DurableObject<Env> {
  private readonly desk: AlertDesk;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.desk = new AlertDesk(
      { get: () => ctx.storage.get<AlertState>(KEY), put: (state) => ctx.storage.put(KEY, state) },
      { webhook: env.ALERT_WEBHOOK_URL, deployEnv: env.DEPLOY_ENV },
    );
  }

  report(report: Report) { return this.desk.report(report); }
  test() { return this.desk.test(); }
  status() { return this.desk.status(); }
}
