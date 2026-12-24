import { useEffect, useState } from 'react';

/**
 * 離線外殼（service worker）的狀態。
 * - shell：這一頁的程式已經存在這台電腦上，而且這一頁由它管（沒有網路重開也打得開）。
 * - waiting：有新版裝好了在等。不會自己套用（活動進行中不能自己換版），按「更新」才換。
 */
export interface Pwa { shell: boolean; waiting: boolean; applying: boolean; apply: () => void; check: () => Promise<boolean> }

const state = { shell: false, waiting: false, applying: false };
const listeners = new Set<() => void>();
let registration: ServiceWorkerRegistration | null = null;
let started = false;

function set(next: Partial<typeof state>) {
  Object.assign(state, next);
  for (const l of listeners) l();
}

function refresh() {
  const sw = navigator.serviceWorker;
  // 第一次安裝時 waiting 只是「還沒接手」，不算新版
  set({ shell: !!sw.controller && !!registration?.active, waiting: !!registration?.waiting && !!sw.controller });
}

function watch(worker: ServiceWorker | null) {
  worker?.addEventListener('statechange', refresh);
}

export function startPwa(): void {
  if (started || !('serviceWorker' in navigator)) return;
  started = true;
  const sw = navigator.serviceWorker;
  let controlled = !!sw.controller;
  // 換版（這個分頁或同一台電腦的另一個分頁按了更新）：重新載入，讓畫面與存好的程式是同一版。
  // 第一次安裝後接手不算換版。
  sw.addEventListener('controllerchange', () => {
    if (controlled) location.reload();
    controlled = true;
    refresh();
  });
  sw.register('/live/sw.js', { scope: '/live/' }).then((reg) => {
    registration = reg;
    watch(reg.installing);
    reg.addEventListener('updatefound', () => { watch(reg.installing); refresh(); });
    refresh();
    void sw.ready.then(refresh);
    // 開著不關的控台也要看得到新版：每小時問一次（只是問，不會自己套用）
    setInterval(() => void reg.update().catch(() => undefined), 3_600_000);
  }).catch(() => undefined);
}

/**
 * 換成等著的那一版。舊的那份手上還有沒回來的請求時，瀏覽器不會換：
 * 先等 2 秒（同一台電腦的舞台可能正在下載圖片或字型，讓它下載完），還沒換掉才請舊的那份放手。
 */
function swap(reg: ServiceWorkerRegistration) {
  const old = reg.active;
  reg.waiting?.postMessage('apply-update');
  setTimeout(() => old?.postMessage('let-go'), 2_000);
}

function apply() {
  if (!registration?.waiting || state.applying) return;
  set({ applying: true });
  swap(registration);
  // 換好會自己重新載入（上面的 controllerchange）；等不到就直接重新載入，這一頁沒回來的請求也會跟著結束
  setTimeout(() => location.reload(), 5_000);
}

/** 向伺服器問有沒有新版。回傳問完之後有沒有新版在等（或正在裝）。 */
async function check(): Promise<boolean> {
  if (!registration) return false;
  await registration.update().catch(() => undefined);
  refresh();
  return !!(registration.waiting || registration.installing);
}

export function usePwa(): Pwa {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return { ...state, apply, check };
}

/**
 * 馬上更新到最新版：向伺服器要新版，裝好就套用（頁面會重新載入）；沒有新版可裝就直接重新載入。
 * 伺服器說這一頁太舊時用。
 */
export async function updateNow(): Promise<void> {
  const reg = registration;
  if (reg) {
    await reg.update().catch(() => undefined);
    const installing = reg.installing;
    if (installing) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20_000);
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' || installing.state === 'redundant') { clearTimeout(timer); resolve(); }
        });
      });
    }
    if (reg.waiting) {
      swap(reg);
      // 換版後會自己重新載入（上面的 controllerchange）；等不到就自己來
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    } else {
      // 沒有新版可裝（問不到，或這台存的外殼和伺服器對不上）：只重新載入的話，拿到的還是這台存的舊程式，
      // 會一直卡在「版本太舊」。把存的程式丟掉，直接跟伺服器拿（離線資料不動；下一次開啟會重新存）
      await reg.unregister().catch(() => undefined);
      if ('caches' in window) {
        for (const key of await caches.keys().catch(() => [] as string[])) if (key.startsWith('fafa-live-shell-')) await caches.delete(key).catch(() => undefined);
      }
    }
  }
  location.reload();
}

/** 有新版在等：一條提示，按了才更新（活動進行中不會自己換版）。 */
export function UpdateBar() {
  const pwa = usePwa();
  if (!pwa.waiting) return null;
  return (
    <div className="update-bar" role="status" data-testid="update-bar">
      <span>有新版本。按「更新」會重新載入這一頁；活動進行中建議等空檔再按。</span>
      <button disabled={pwa.applying} onClick={pwa.apply}>{pwa.applying ? '更新中…' : '更新'}</button>
    </div>
  );
}

/** 伺服器不收這一版了：一定要更新才能繼續。 */
export function MustUpdate() {
  const [busy, setBusy] = useState(false);
  return (
    <div className="warn row" role="alert" data-testid="must-update">
      <span>這個頁面的版本太舊，伺服器已經不接受。請按「更新」。</span>
      <button className="primary" disabled={busy} onClick={() => { setBusy(true); void updateNow(); }}>{busy ? '更新中…' : '更新'}</button>
    </div>
  );
}
