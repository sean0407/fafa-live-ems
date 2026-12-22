import {
  allowTest, applyReport, freshState, parseWebhook, planSend, settleSend, testText, waiting, webhookBody,
  type AlertState, type LastSend, type Report, type SendResult, type Service,
} from './alert-rules.js';

/** 等聊天服務回應最多這麼久 */
export const SEND_TIMEOUT_MS = 5_000;
/** 測試排隊最多等這麼久（前面有正式的通知在送）；輪到時已經超過就不送了 */
export const TEST_WAIT_MS = 6_000;

export interface DeskStore { get(): Promise<AlertState | undefined>; put(state: AlertState): Promise<void> }
export interface DeskConfig { webhook: string | undefined; deployEnv: string | undefined }
export interface DeskStatus {
  last: LastSend | null;
  /** 最近一次檢查資料庫的時間與結果 */
  checkedAt: number | null; dbDown: boolean;
  /** 最近一次收到排程工作的結果 */
  jobsAt: number | null;
  /** 該說但還沒送到的 */
  waiting: string[];
}
export type TestResult = { sent: false; why: 'none' | 'bad' | 'limited' | 'busy' } | { sent: true; result: SendResult };

/**
 * 送一則到聊天服務。只回結果的種類：錯誤物件與對方的回應都可能帶著網址，一律不往外傳、不記錄。
 * 不跟隨轉址：網址就是金鑰，不能被帶到清單以外的主機。
 */
export async function sendWebhook(hook: { service: Service; url: string }, text: string, timeoutMs = SEND_TIMEOUT_MS): Promise<SendResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(hook.url, {
      method: 'POST', redirect: 'manual', signal,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(webhookBody(hook.service, text)),
    });
    void res.body?.cancel().catch(() => undefined);
    if (res.ok) return 'ok';
    // 瀏覽器規格的 opaqueredirect 狀態是 0
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) return 'redirect';
    return res.status >= 500 ? 'server' : 'refused';
  } catch {
    return signal.aborted ? 'timeout' : 'network';
  }
}

/**
 * 通知的窗口：記著哪些狀況已經通知過，決定要不要送。整個系統只有一個（AlertBox 這個 Durable Object 包著它），
 * 所以不管是哪個 Worker 執行個體來報，都用同一份紀錄去重。
 */
export class AlertDesk {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: DeskStore, private readonly config: DeskConfig, private readonly now: () => number = Date.now) {}

  /** 一個一個做：等聊天服務回應時，下一份報告不能拿到還沒更新的紀錄 */
  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** 排程每分鐘報一次狀況 */
  report(report: Report): Promise<void> {
    return this.inTurn(async () => {
      const hook = parseWebhook(this.config.webhook);
      if (hook.state !== 'ready') return;
      const state = (await this.store.get()) ?? freshState();
      applyReport(state, report, this.now());
      const plan = planSend(state, this.now(), this.config.deployEnv);
      await this.store.put(state);
      if (!plan) return;
      const result = await sendWebhook(hook, plan.text);
      settleSend(state, plan, result, this.now());
      await this.store.put(state);
      if (result !== 'ok') console.error(JSON.stringify({ at: 'alert_send_failed', result }));
    });
  }

  /**
   * 平台後台的「送一則測試」。正式的通知優先：測試只在排隊時占次數、記結果，等聊天服務回應時不擋後面的正式通知。
   * 太頻繁、還沒設定、排太久時不送。
   */
  async test(): Promise<TestResult> {
    const hook = parseWebhook(this.config.webhook);
    if (hook.state !== 'ready') return { sent: false, why: hook.state };
    const asked = this.now();
    const no = await this.inTurn(async () => {
      if (this.now() - asked > TEST_WAIT_MS) return 'busy' as const;
      const state = (await this.store.get()) ?? freshState();
      if (!allowTest(state, this.now())) return 'limited' as const;
      await this.store.put(state);
      return null;
    });
    if (no) return { sent: false, why: no };
    const result = await sendWebhook(hook, testText(this.config.deployEnv, this.now()));
    const saved = this.inTurn(async () => {
      const state = (await this.store.get()) ?? freshState();
      state.last = { at: this.now(), kind: 'test', result };
      await this.store.put(state);
    }).catch(() => undefined);
    // 前面若有正式的通知在送，不等它：結果先回給畫面
    await Promise.race([saved, new Promise((r) => setTimeout(r, 1_000))]);
    return { sent: true, result };
  }

  async status(): Promise<DeskStatus> {
    const st = (await this.store.get()) ?? freshState();
    return { last: st.last, checkedAt: st.checkedAt, dbDown: !!st.streaks.db, jobsAt: st.jobsAt, waiting: waiting(st) };
  }
}
