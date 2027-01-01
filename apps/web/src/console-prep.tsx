import { useCallback, useEffect, useRef, useState } from 'react';
import type { Look } from '@fafa/core';
import { StageDefs } from '@fafa/ui/stage-defs';
import { useOwnFont } from '@fafa/ui/company-font';
import './admin.css';
import { CheckinPanel } from './Checkin';
import { useAsync, useQuietReload } from './hooks';
import { LookEditor, type LookPart } from './Look';
import { RosterPanel, type RosterData } from './Roster';
import { SeatMapCard } from './SeatMap';
import { StageImagesPanel } from './StageImages';
import { api, ApiError, fetchFile, supabase } from './supabase';
import { FontCheckCard } from './WinnerDisplay';

// 控台左邊「準備」的四塊（AC-ONE-06）：名單、座位、報到、外觀。和後台用同一份元件，控台用到才下載，不放進離線包。

export type PrepPart = 'roster' | 'seats' | 'checkin' | 'look';
/** 從流程點過來、要看外觀的哪一塊；n 每按一次加一 */
export interface PrepFocus { n: number; part: LookPart }
interface Detail extends RosterData { event: { name: string; status: string }; look: Look }

export function PrepPanels({ eventId, part, focus, refresh, closed, onStatus, onLook }: {
  eventId: string; /** 現在看的那一塊；null 是整個藏起來 */ part: PrepPart | null; focus: PrepFocus | null;
  /** 換了就安靜重讀 */ refresh: number; closed: boolean; /** 活動的狀態和剛剛不一樣了（時間到自動開始） */ onStatus: () => void; /** 外觀存好了 */ onLook: () => void;
}) {
  const [data, setData] = useState<Detail | null>(null);
  const [notice, setNotice] = useState('');
  const [loads, setLoads] = useState(0);
  const { error, busy, run } = useAsync();
  // 看過的留著：換去別塊再回來，填到一半的還在
  const [seen, setSeen] = useState<PrepPart[]>([]);
  if (part && !seen.includes(part)) setSeen([...seen, part]);
  // 名單有姓名與個人連結：看過「名單」才讀
  const names = seen.includes('roster');
  const query = useRef('');
  const latest = useRef(0);
  /** 改過幾次外觀：改之前發出的請求晚回來，不能把剛改好的蓋回舊的 */
  const edits = useRef(0);
  // 登出或換了人（別的分頁也算）、沒有權限了：名單有姓名與個人連結，馬上收掉
  const [gone, setGone] = useState(false);
  const drop = useCallback(() => { latest.current += 1; query.current = ''; setData(null); }, []);
  useEffect(() => {
    let stop = false, who: string | undefined, off: (() => void) | undefined;
    void supabase().then((sb) => {
      if (stop) return;
      off = sb.auth.onAuthStateChange((_e, s) => {
        who ??= s?.user.id;
        if (who && s?.user.id !== who) { drop(); setGone(true); }
      }).data.subscription.unsubscribe;
    }, () => undefined);
    return () => { stop = true; off?.(); };
  }, [drop]);
  const ask = useCallback(async (q: string) => {
    const mine = ++latest.current, was = edits.current;
    // 搜尋的字放在請求內容，不放網址（網址會留在存取紀錄）
    const next = await api<Detail>(q ? `/events/${eventId}/search` : `/events/${eventId}${names ? '' : '?roster=0'}`, q ? { method: 'POST', body: JSON.stringify({ q }) } : undefined)
      .catch((e: unknown) => { if (e instanceof ApiError && [401, 403, 404].includes(e.status)) drop(); throw e; });
    if (mine !== latest.current) return;
    setData((d) => (d && was !== edits.current ? { ...next, look: d.look } : next));
    setLoads((n) => n + 1);
  }, [eventId, names, drop]);
  const load = useCallback((q = query.current) => run(async () => { query.current = q; await ask(q); }), [ask, run]);
  useEffect(() => { void load(); }, [load]);
  useQuietReload(refresh, null, () => ask(query.current), () => undefined, part === null);
  const reload = useCallback(() => { void load(); onStatus(); }, [load, onStatus]);
  useEffect(() => { setNotice(''); }, [part]);
  const [lookPart, setLookPart] = useState<LookPart>('main');
  const went = useRef(0);
  useEffect(() => { if (focus && went.current !== focus.n) { went.current = focus.n; setLookPart(focus.part); } }, [focus?.n]);
  const fontReady = useOwnFont(eventId, data && (data.look.font === 'own' || part === 'look') ? data.look.fontHash : null, (hash) => fetchFile(`/events/${eventId}/font/${hash}`));
  const looked = (look: Look) => { edits.current += 1; onLook(); setData((d) => (d ? { ...d, look } : d)); };
  const draw = (p: PrepPart, d: Detail) => {
    switch (p) {
      case 'roster': return <RosterPanel eventId={eventId} data={d} closed={closed} active={part === p} failed={!!error} onNotice={setNotice} reload={load} />;
      case 'seats': return <SeatMapCard eventId={eventId} total={d.usage.total} turn={loads} image={d.look.seatmap} closed={closed} />;
      case 'checkin': return <CheckinPanel eventId={eventId} status={d.event.status} eventName={d.event.name} total={d.usage.total} closed={closed} look={d.look} onLookChanged={looked} onStatusChanged={reload} />;
      case 'look': return <>
        <LookEditor fontReady={fontReady} part={lookPart} onPart={setLookPart} active={part === p} eventId={eventId} eventName={d.event.name} look={d.look} readOnly={closed} onChanged={looked} />
        <StageImagesPanel eventId={eventId} closed={closed} />
        <FontCheckCard eventId={eventId} theme={d.look.theme} font={d.look.font} />
      </>;
    }
  };
  if (gone) return <p className="warn" role="alert" hidden={!part} data-testid="prep-gone">登入的人變了。重新整理這一頁，再繼續改。</p>;
  return (
    <div className="adm con-edit" hidden={!part}>
      <StageDefs />
      {error && <div className="card stack"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p>{!data && <div className="row"><button disabled={busy} onClick={() => void load()}>再試一次</button></div>}</div>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!data ? !error && <p className="muted" role="status">載入中…</p> : seen.map((p) => <div key={p} hidden={part !== p} data-testid={`prep-${p}-panel`}>{draw(p, data)}</div>)}
    </div>
  );
}
