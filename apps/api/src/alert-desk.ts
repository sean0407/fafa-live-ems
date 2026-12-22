import {
  allowTest, applyReport, freshState, parseWebhook, planSend, settleSend, testText, webhookBody,
  type AlertState, type LastSend, type Report, type SendResult, type Service,
} from './alert-rules.js';

/** 等聊天服務回應最多這麼久 */
export const SEND_TIMEOUT_MS = 5_000;

export interface DeskStore { get(): Promise<AlertState | undefined>; put(state: AlertState): Promise<void> }
export interface DeskConfig { webhook: string | undefined; deployEnv: string | undefined }
export interface DeskStatus { last: LastSend | null; checkedAt: number | null }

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

  /** 平台後台的「送一則測試」。太頻繁或還沒設定時不送。 */
  test(): Promise<{ sent: false; why: 'off' | 'limited' } | { sent: true; result: SendResult }> {
    return this.inTurn(async () => {
      const hook = parseWebhook(this.config.webhook);
      if (hook.state !== 'ready') return { sent: false as const, why: 'off' as const };
      const state = (await this.store.get()) ?? freshState();
      if (!allowTest(state, this.now())) return { sent: false as const, why: 'limited' as const };
      await this.store.put(state);
      const result = await sendWebhook(hook, testText(this.config.deployEnv, this.now()));
      state.last = { at: this.now(), kind: 'test', result };
      await this.store.put(state);
      return { sent: true as const, result };
    });
  }

  async status(): Promise<DeskStatus> {
    const state = await this.store.get();
    return { last: state?.last ?? null, checkedAt: state?.checkedAt ?? null };
  }
}
