import { useEffect, useRef, useState } from 'react';

export interface SelfQr { mode: 'off' | 'static' | 'dynamic'; url: string | null; refreshMs: number; checkin: 'before' | 'open' | 'closed'; /** 動態 QR 到這個時間就掃不進去了 */ until?: number }
/** 問一次活動 QR。伺服器說不行（憑證失效等）回 null；連不上就丟出錯誤。 */
export type AskSelfQr = (signal: AbortSignal) => Promise<SelfQr | null>;
const QR_FETCH_TIMEOUT_MS = 8_000;

/** 舞台與控台用連線憑證問。 */
export const askAsRoom = (eventId: string, token: () => Promise<string>): AskSelfQr => async (signal) => {
  const res = await fetch(`/api/live/${eventId}/self-qr`, { method: 'POST', headers: { authorization: `Room ${await token()}` }, signal });
  return res.ok ? ((await res.json()) as SelfQr) : null;
};

/**
 * 活動 QR（自助報到）：歡迎牆與報到站共用。動態 QR 每 30 秒換一次：伺服器說這一段還剩多久，到了就再拿。
 * 拿不到（斷線）時先把動態的收起來：過期的 QR 掃了也不能報到，不如不顯示。
 * key 換了（別場活動、重新登入）就重新開始。還沒問到是 undefined。
 */
export function useSelfQr(key: string, active: boolean, ask: AskSelfQr): SelfQr | null | undefined {
  const [qr, setQr] = useState<SelfQr | null | undefined>(undefined);
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => {
    setQr(undefined);
    if (!active) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let abort: AbortController | null = null;
    const load = async () => {
      let next = 5_000;
      const mine = abort = new AbortController();
      // 網路卡住沒有回應時不要一直等：放棄這一次，等一下再拿
      const giveUp = setTimeout(() => mine.abort(), QR_FETCH_TIMEOUT_MS);
      try {
        const v = await Promise.race([
          latest.current(mine.signal),
          new Promise<never>((_, no) => mine.signal.addEventListener('abort', () => no(new Error('timeout')), { once: true })),
        ]);
        if (stop) return;
        if (v) {
          next = Math.min(Math.max(v.refreshMs, 1_000), 30_000);
          // 短碼在下一段結束前都還收：這一段剩下的時間再加 30 秒
          setQr(v.mode === 'dynamic' ? { ...v, until: Date.now() + v.refreshMs + 30_000 } : v);
        } else setQr(null);
      } catch {
        if (!stop) setQr((old) => (!old || old.mode === 'dynamic' ? null : old));
      } finally {
        clearTimeout(giveUp);
      }
      if (!stop) timer = setTimeout(() => void load(), next);
    };
    void load();
    return () => { stop = true; clearTimeout(timer); abort?.abort(); };
  }, [key, active]);
  // 一直拿不到新的：畫面上這張到期就收起來，不讓人掃一張已經不能用的 QR
  const until = qr?.until;
  useEffect(() => {
    if (!until) return;
    const t = setTimeout(() => setQr((old) => (old?.until === until ? null : old)), Math.max(0, until - Date.now()));
    return () => clearTimeout(t);
  }, [until]);
  return qr;
}
