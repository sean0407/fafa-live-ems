import { useEffect, useRef, useState } from 'react';
import type { DrawView, OfflineSource, PartyView, StageBoard, StageGear, StageIntro, TeamView } from '@fafa/protocol';
import { sweepControl } from './control-store';
import { SOUND_SET, type MusicSettings, type MusicState, type SfxId } from '@fafa/core/music';
import { saveMusic } from './bgm';
import { saveOwnFont } from '@fafa/ui/company-font';
import { readLiveFont } from './own-font';
import { clearLocal, drawStep, getLocal, keepForever, localExpired, mediaUrls, noteDraw, offlineReady, saveFonts, saveMedia, sweepLocal, tunesReady, updateLocal, type LocalEvent, type LocalOffline, type OfflinePack } from './offline-store';
import { livePost } from './token';
import type { Pwa } from './pwa';
import { StationSync, type Stations } from './station-sync';

/** 多久重新下載一次離線資料 */
const REFRESH_MS = 60_000;

/** 這台自己記的幾項 */
type LocalChange = Partial<Pick<LocalEvent, 'offline' | 'scene' | 'image' | 'sceneDirty' | 'music' | 'musicDirty' | 'shown' | 'spin' | 'orders'>>;

export interface OfflineData {
  /** 這台電腦上存的這場活動（沒有是 null） */
  local: LocalEvent | null;
  /** 本機資料讀過了 */
  loaded: boolean;
  /** 瀏覽器答應長期保存了沒（還沒問是 null） */
  kept: boolean | null;
  saving: boolean;
  error: string;
  refresh: () => Promise<void>;
  clear: () => Promise<void>;
  patch: (change: LocalChange | ((prev: LocalEvent) => LocalChange)) => Promise<boolean>;
  /** 改各報到站的同步狀態：讀、改、寫在同一筆交易裡（兩個視窗同時收也不會互相蓋掉）。fn 回傳 null 表示不改。 */
  /** 回傳有沒有成功（寫進這台了，或本來就不用改）。false：沒有寫成功 */
  stations: (fn: (prev: Stations) => Stations | null) => Promise<boolean>;
}

/**
 * 主控的控台持續把活動資料存到這台電腦（AC-OFF-01）。
 * holder：伺服器說這台是不是主控（me／other／none；還沒問到是 null）。只有主控而且連著線才下載；
 * 伺服器說主控是別台，而且這台沒有離線中的紀錄，就把這台的資料清掉。
 */
export function useOfflineData(eventId: string, opts: { holder: 'me' | 'other' | 'none' | null; online: boolean; getToken: () => Promise<string>; draw?: DrawView | null }): OfflineData {
  const [local, setLocal] = useState<LocalEvent | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [kept, setKept] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busy = useRef(false);
  const getToken = useRef(opts.getToken);
  getToken.current = opts.getToken;
  // 「這台現在可以存名單嗎」：清除、失去主控、失去權限時換一個號碼，在那之前開始的下載就算抓回來了也不寫
  const gen = useRef(0);
  const holder = useRef(opts.holder);
  holder.current = opts.holder;

  const clear = useRef(async () => {
    gen.current += 1;
    await clearLocal(eventId).catch(() => undefined);
    setLocal(null);
  });

  useEffect(() => {
    let stop = false;
    void (async () => {
      // 過期的（活動日過了 24 小時、彩排資料放了一天）先清掉，再讀這一場
      await sweepLocal().catch(() => undefined);
      // 控台的離線紀錄（含得獎者姓名）過了保存期限也在這裡清：不必等到下次切離線
      await sweepControl().catch(() => undefined);
      const have = await getLocal(eventId).catch(() => null);
      if (stop) return;
      setLocal(have);
      setLoaded(true);
      if (have) setKept(await navigator.storage?.persisted?.().catch(() => false) ?? false);
    })();
    // 控台一直開著的時候，到期也要清（每 10 分鐘看一次）
    const timer = setInterval(() => {
      void sweepLocal().then((gone) => { if (!stop && gone.includes(eventId)) { gen.current += 1; setLocal(null); } }, () => undefined);
    }, 600_000);
    return () => { stop = true; clearInterval(timer); };
  }, [eventId]);

  const again = useRef(false);
  const refresh = useRef(async () => {
    // 正在下載時又有人要求更新（剛切換離線）：這一輪做完再下載一次，拿到的才是最後的狀態
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    setSaving(true);
    const mine = gen.current;
    try {
      const pack = await livePost<OfflinePack>(eventId, 'offline/pack', {}, getToken.current());
      // 這場活動主題的字型順便存到這台電腦。不等它：存不了或很慢都不影響離線就緒（離線時改用系統字型）
      void saveFonts(pack.look.theme, pack.look.scene, pack.look.font ?? null);
      if (pack.look.font === 'own' && pack.look.fontHash) void saveOwnFont(eventId, pack.look.fontHash, readLiveFont(eventId, () => getToken.current()));
      // 音樂比較大：名單與圖片先存好能用，音樂存完再記上
      const tunes = saveMusic().catch(() => false);
      const [media, keep] = await Promise.all([saveMedia(mediaUrls(pack)), keepForever()]);
      const savedAt = Date.now();
      // 下載圖片的這段時間裡這台被清除、失去主控或權限了：抓回來的名單不能再寫進去
      if (gen.current !== mine || holder.current !== 'me') return;
      // 活動日已經過了：不存（伺服器過幾天也不會再給）
      if (localExpired({ pack, savedAt })) {
        await clear.current();
        setError('活動日已經過了，名單不再存到這台電腦。');
        return;
      }
      // 和這台自己記的（切換離線、場景）合在同一筆交易裡寫：
      // 這台在沒有網路時自己切的離線（伺服器還不知道）不能被蓋掉；其他以伺服器為準
      const record = await updateLocal(eventId, (was) => {
        if (gen.current !== mine) return null;
        // 主辦退回並清除過：這台記著的上一輪（得獎、報到站的狀態、場景）都不能帶進來
        const prev = was && (was.pack.round ?? 0) !== (pack.round ?? 0) ? { tunes: was.tunes } as Partial<LocalEvent> : was;
        const offline: LocalOffline | null = prev?.offline && !prev.offline.reported ? prev.offline : pack.event.offline ? { ...pack.event.offline, reported: true } : null;
        // 這份資料已經有的那幾輪不必再另外記
        const shown = (prev?.shown ?? []).filter((v) => !(pack.draws ?? []).some((d) => d.id === v.id));
        const spin = prev?.spin && prev.spin.seq > Number(pack.lastSeq ?? 0) ? prev.spin : null;
        return { ...(shown.length > 0 ? { shown } : {}), ...(prev?.orders ? { orders: prev.orders } : {}), ...(spin ? { spin } : {}), eventId, pack, savedAt, epoch: pack.event.epoch, media, tunes: prev?.tunes, offline, ...(prev?.music ? { music: prev.music } : {}), ...(prev?.musicDirty ? { musicDirty: true } : {}), ...(prev?.scene ? { scene: prev.scene, image: prev.image ?? null } : {}), ...(prev?.sceneDirty ? { sceneDirty: true } : {}), ...(prev?.stations ? { stations: prev.stations } : {}) };
      });
      if (!record) return;
      setLocal(record);
      setKept(keep);
      setError(media ? '' : '有些圖片沒有存成功，等一下會再試。');
      void tunes.then(async (ok) => {
        if (ok === tunesReady(record) || gen.current !== mine) return;
        const next = await updateLocal(eventId, (prev) => (prev && gen.current === mine ? { ...prev, tunes: ok ? SOUND_SET : undefined } : null));
        if (next && gen.current === mine) setLocal(next);
      }).catch(() => undefined);
    } catch (e) {
      const { status, code } = e as { status?: number; code?: string };
      // 伺服器明說不行（不是成員了、活動不見了、活動日過了）：這台的名單也清掉
      if (status === 401 || status === 403 || status === 404 || code === 'pack_expired') await clear.current();
      setError((e as Error).message || '離線資料沒有下載成功。');
    } finally {
      busy.current = false;
      setSaving(false);
      if (again.current) { again.current = false; void refresh.current(); }
    }
  });

  const active = opts.holder === 'me' && opts.online;
  useEffect(() => {
    if (!active || !loaded) return;
    void refresh.current();
    const timer = setInterval(() => void refresh.current(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, loaded]);

  // 抽獎每走一步（開始、公布、取消、作廢）馬上更新這台的資料：下一秒斷線，離線時看到的也是同一個結果。
  // 剛開始、剛公布的那一輪先記在這台，不等下載完
  const step = drawStep(opts.draw);
  const lastStep = useRef('');
  useEffect(() => {
    // 這台還不能記（沒連上、本機資料還沒讀完）就先不算看過：等可以記了再補上
    if (!active || !loaded || step === '' || lastStep.current === step) return;
    const first = lastStep.current === '';
    lastStep.current = step;
    if (first && step === 'idle') return;
    const view = opts.draw ?? null;
    void patch.current((prev) => noteDraw(prev, view));
    void refresh.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只看抽獎走到哪一步
  }, [step, active, loaded]);

  // 伺服器說主控是別台了：名單不留在這台。這台先前在沒有網路時切的離線也一起作廢——現場已經由另一台主持。
  // （T16 之後這台可能有還沒同步的離線抽獎結果，那時要先留著結果再清名單，見 tasks.md T17。）
  const lost = opts.holder === 'other' && loaded && local !== null;
  useEffect(() => { if (lost) void clear.current(); }, [lost]);

  // 這台自己記的改動一個接一個寫：連按兩個場景時，後按的一定後寫（重新整理後看到的是最後按的那一個）
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** 回傳有沒有真的存進這台電腦 */
  const patch = useRef((change: LocalChange | ((prev: LocalEvent) => LocalChange)): Promise<boolean> => {
    const mine = gen.current;
    const work = queue.current.then(async () => {
      const next = await updateLocal(eventId, (prev) => (prev && gen.current === mine ? { ...prev, ...(typeof change === 'function' ? change(prev) : change) } : null)).catch(() => null);
      if (next) setLocal(next);
      return !!next;
    });
    queue.current = work;
    return work;
  });

  const stations = useRef((fn: (prev: Stations) => Stations | null) => {
    const mine = gen.current;
    const work = queue.current.then(async () => {
      let ran = false;
      let failed = false;
      const next = await updateLocal(eventId, (prev) => {
        if (!prev || gen.current !== mine) return null;
        ran = true;
        const changed = fn(prev.stations ?? {});
        return changed ? { ...prev, stations: changed } : null;
      }).catch(() => { failed = true; return null; });
      if (next) setLocal(next);
      return ran && !failed;
    });
    queue.current = work;
    return work;
  });

  return { local, loaded, kept, saving, error, refresh: refresh.current, clear: clear.current, patch: patch.current, stations: stations.current };
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
const day = (ms: number) => new Date(ms).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
/** 資料的更新時間：今天的只寫幾點幾分，不是今天的加上日期 */
export const savedLabel = (ms: number, now = Date.now()) => (day(ms) === day(now) ? clock(ms) : `${day(ms)} ${clock(ms)}`);

export const SOURCE_LABELS: Record<OfflineSource, string> = { synced: '已同步的報到', all: '全部名單都算已到' };

/**
 * 控台的離線區塊：離線就緒了沒、資料的更新時間、切換離線與回到線上、清除這台電腦的資料。
 * 「離線就緒」只有在程式、活動資料、圖片都存好，而且瀏覽器答應長期保存時才顯示。
 */
export function OfflineCard(props: {
  data: OfflineData; pwa: Pwa; mine: boolean; online: boolean;
  offline: { since: string; source: OfflineSource; reported?: boolean } | null;
  busy: boolean; error: string;
  /** 要讓操作者知道的事（例如：先前在沒有網路時切的離線沒有套用） */
  notice?: string;
  onOffline: (source: OfflineSource) => void; onOnline: () => void;
}) {
  const { data, pwa, mine, online, offline } = props;
  const [asking, setAsking] = useState(false);
  const [source, setSource] = useState<OfflineSource | null>(null);
  const [clearing, setClearing] = useState(false);
  const local = data.local;
  const ready = offlineReady(pwa.shell, data.kept, local);
  const total = local?.pack.roster.length ?? 0;
  const here = local?.pack.here.length ?? 0;
  useEffect(() => { if (offline) setAsking(false); }, [offline]);

  return (
    <section className="card stack offline-card" data-testid="offline-card" data-ready={ready} data-offline={offline ? offline.source : 'no'}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>離線備援</h2>
        {ready
          ? <span className="status" data-s="online" data-testid="offline-ready">離線就緒</span>
          : <span className="status" data-testid="offline-not-ready">還沒離線就緒</span>}
      </div>
      {local
        ? <p style={{ margin: 0 }} data-testid="offline-saved">這台電腦存的資料更新於 <strong>{savedLabel(local.savedAt)}</strong>：名單 {total} 人、已報到 {here} 人。</p>
        : <p className="muted" style={{ margin: 0 }}>{mine ? (data.saving ? '正在把活動資料存到這台電腦…' : '這台電腦還沒有這場活動的資料。') : '開場後，主控的這台電腦會把活動資料存下來，網路斷了也能繼續。'}</p>}
      {local && !ready && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-warn">
          {data.kept === false
            ? '這個瀏覽器不肯長期保存資料，存好的活動資料可能被它自己清掉，所以不算離線就緒。請改用 Chrome 或 Edge 的一般視窗（不要用無痕模式），並把這一頁加入書籤後重新整理。'
            : !pwa.shell
              ? '程式還沒完整存到這台電腦。請在有網路時重新整理這一頁一次。'
              : !local.media ? '有些圖片還沒存好，等一下會再試。' : !tunesReady(local) ? '音樂還沒存好，等一下會再試。' : '正在確認…'}
        </p>
      )}
      {data.error && <p className="error" role="alert" style={{ margin: 0 }}>{data.error}</p>}
      {offline && (
        <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-on">
          現在是<strong>離線進行</strong>（{clock(Date.parse(offline.since))} 起；抽獎用的報到資料：{SOURCE_LABELS[offline.source]}）。
          {offline.reported === false && '伺服器還不知道，連上線後會自動補報。'}
        </p>
      )}
      {offline && mine && local && <StationSync local={local} change={data.stations} />}
      {props.notice && <p className="warn" role="status" style={{ margin: 0 }} data-testid="offline-notice">{props.notice}</p>}
      {props.error && <p className="error" role="alert" style={{ margin: 0 }}>{props.error}</p>}
      {asking && !offline ? (
        <div className="warn stack" role="alertdialog" aria-label="確認切換離線">
          <span>確定切換成離線進行？切換後現場由這台電腦主持，參加者的手機會顯示「請看大螢幕」，線上的抽獎與問答先停用；進行中的個人問答停在目前進度，回到線上後可以接著玩。</span>
          <fieldset className="plain stack" style={{ gap: 6 }}>
            <legend>離線期間抽獎用的報到資料（一定要選）</legend>
            <label className="row"><input type="radio" name="offline-source" checked={source === 'synced'} onChange={() => setSource('synced')} /> 已同步的報到{local ? `（${here} 人）` : ''}</label>
            <label className="row"><input type="radio" name="offline-source" checked={source === 'all'} onChange={() => setSource('all')} /> 全部名單都算已到{local ? `（${total} 人）` : ''}</label>
            {source === 'all' && <span className="muted">這等於暫時放寬「已報到才抽得到」，會記進抽獎規則與操作紀錄。</span>}
          </fieldset>
          <div className="row">
            <button className="primary" disabled={props.busy || source === null} onClick={() => source && props.onOffline(source)} data-testid="offline-confirm">確定切換離線</button>
            <button disabled={props.busy} onClick={() => setAsking(false)}>先不要</button>
          </div>
        </div>
      ) : clearing ? (
        <div className="warn stack" role="alertdialog" aria-label="確認清除離線資料">
          <span>確定清除這台電腦上這場活動的資料（名單、題庫、圖片）？清除後這台電腦在沒有網路時就打不開這場活動；有網路時會再下載。</span>
          <div className="row">
            <button className="danger" onClick={() => { setClearing(false); void data.clear(); }}>確定清除</button>
            <button onClick={() => setClearing(false)}>先不要</button>
          </div>
        </div>
      ) : (
        <div className="row">
          {offline
            ? <button className="primary" disabled={props.busy || !mine} onClick={props.onOnline} data-testid="offline-leave">回到線上</button>
            : <button disabled={props.busy || !mine || !local} onClick={() => { setSource(null); setAsking(true); }} data-testid="offline-enter">切換離線…</button>}
          {mine && online && <button disabled={data.saving} onClick={() => void data.refresh()}>{data.saving ? '更新中…' : '立即更新離線資料'}</button>}
          {local && !offline && <button onClick={() => setClearing(true)}>清除這台電腦的離線資料…</button>}
        </div>
      )}
    </section>
  );
}

/**
 * 同一台電腦上控台與舞台視窗之間的通道（沒有網路時舞台靠它知道現在要顯示什麼）。
 * 傳場景、是否離線，以及離線時舞台要顯示的抽獎、舞台模式問答、抽獎規則與得獎者總覽畫面（和房間給舞台的是同一種：揭曉後才有得獎者）。不傳名單。
 */
export const localChannel = (eventId: string) => new BroadcastChannel(`fafa-live:${eventId}`);
export type LocalMessage =
  | { t: 'ask' }
  /** 控台按了一個氣氛音效（連不上房間時走這裡） */
  | { t: 'sfx'; k: SfxId }
  /** 控台調了音量、靜音、立體場景（連不上房間時走這裡） */
  | { t: 'gear'; v: StageGear }
  /** 舞台視窗上按了救場（或收起）：控台跟著換，抽獎才會停在這裡 */
  | { t: 'rescue'; on: boolean }
  | { t: 'state'; scene: string | null; /** 控台剛按了救場（on）或收起（off）、房間還沒回覆：舞台就算還連著也先照這個 */ rescue?: 'on' | 'off'; /** 場景是自訂圖片時是哪一張、出場頁時是哪一頁 */ image?: string | null; /** 那一頁出場的內容 */ intro?: StageIntro | null; /** 背景音樂：控台現在調成怎樣、後台的設定 */ music?: { state: MusicState; settings: MusicSettings }; offline: { source: OfflineSource } | null; draw?: DrawView | null; team?: TeamView | null; /** 離線的前奏搶答 */ party?: PartyView | null; board?: StageBoard | null };
