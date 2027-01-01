import { useSyncExternalStore, type ComponentType } from 'react';

/**
 * 用到才下載的頁面。preload() 先拿起來放著；拿好了就直接畫，不會閃一下「載入中」。
 * 沒拿到（網路斷了，或剛換版、舊的檔案不在了）：說清楚並給重新整理，不是整頁空白。
 */
export function later<P extends object>(get: () => Promise<ComponentType<P>>, failed = '這一頁沒有載入成功。請確認網路後按「重新整理」。'): ComponentType<P> & { preload: () => void } {
  let page: ComponentType<P> | 'failed' | null = null;
  let asked = false;
  const listeners = new Set<() => void>();
  const preload = () => {
    if (asked) return;
    asked = true;
    get().then((c) => { page = c; }, () => { page = 'failed'; }).finally(() => { for (const l of listeners) l(); });
  };
  const subscribe = (l: () => void) => { listeners.add(l); preload(); return () => { listeners.delete(l); }; };
  function Later(props: P) {
    const Page = useSyncExternalStore(subscribe, () => page);
    if (Page === 'failed') {
      return (
        <div className="card stack" data-testid="page-failed">
          <p className="error" role="alert" style={{ margin: 0 }}>{failed}</p>
          <div className="row"><button className="primary" onClick={() => location.reload()}>重新整理</button></div>
        </div>
      );
    }
    return Page ? <Page {...props} /> : <p className="muted">載入中…</p>;
  }
  return Object.assign(Later, { preload });
}
