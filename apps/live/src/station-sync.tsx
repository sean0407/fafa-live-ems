import { useMemo, useRef, useState } from 'react';
import {
  SYNC_FILE_MAX_CHARS, decodeSyncCode, looksLikeSyncCode, mergeStationHere, readSyncFile, snapshotNewer, syncKeyBytes, type StationSnapshot,
} from '@fafa/core';
import type { LocalEvent } from './offline-store';
import { Scanner } from './Scanner';

export type Stations = Record<string, StationSnapshot>;

/**
 * 把同步碼（QR 的文字）或同步檔的內容讀成一站的報到狀態。簽章不對、不是這場活動的都不收。
 */
export async function readStationSync(syncKey: string, eventCode: string, text: string): Promise<StationSnapshot | { error: string }> {
  const key = syncKeyBytes(syncKey);
  if (looksLikeSyncCode(text)) {
    const d = await decodeSyncCode(key, eventCode, text.trim().toUpperCase());
    if ('error' in d) return { error: d.error === 'mac' ? '這個同步碼不是這場活動的報到站產生的、是主辦退回之前的，或內容被改過。' : '同步碼不完整，請重新掃一次或重新貼上。' };
    return { ...d, via: 'code', walkIns: [] };
  }
  if (text.length > SYNC_FILE_MAX_CHARS) return { error: '這個檔案太大，不是同步檔。' };
  const f = await readSyncFile(key, eventCode, text);
  if ('error' in f) return { error: f.error === 'event' ? '這個同步檔是別場活動的。' : f.error === 'mac' ? '這個同步檔不是這場活動的報到站產生的、是主辦退回之前的，或內容被改過。' : '這不是同步碼，也不是同步檔。' };
  return { device: f.device, name: f.name, n: f.n, at: f.at, rosterVersion: f.rosterVersion, ids: f.ids, gone: f.gone, via: 'file', walkIns: f.walkIns };
}

/**
 * 把新的一份放進各站清單：同一站只留次數最大的一份（後一份取代前一份）。
 * 同步碼帶不了現場新增的來賓：用同步碼取代先前的同步檔時，先前帶進來的來賓留著。
 * 兩站對同一個人一站取消、一站報到時，取消優先（寧可少算，不把取消的人放進獎池）；回線後以伺服器照時間算的為準。
 * 回傳 null 表示不用換（同一份重掃，或拿到的比手上的舊）。
 */
export function placeSnapshot(prev: Stations, snap: StationSnapshot): Stations | null {
  const old = prev[snap.device];
  if (!snapshotNewer(snap, old)) return null;
  return { ...prev, [snap.device]: snap.via === 'code' && old ? { ...snap, walkIns: old.walkIns } : snap };
}

const clock = (sec: number) => new Date(sec * 1000).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * 控台離線時的「報到站同步」（AC-OFF-04）：掃報到站的同步碼、貼上文字、或匯入同步檔，
 * 把各站在沒有網路時記的報到併進這台的「已報到」。每站只留最新的一份；伺服器最後的狀態加上各站已報到的人，再拿掉各站取消的人。
 */
export function StationSync({ local, change }: { local: LocalEvent; change: (fn: (prev: Stations) => Stations | null) => Promise<boolean> }) {
  const [scanning, setScanning] = useState(false);
  const [text, setText] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const busy = useRef(false);
  const stations = local.stations ?? {};
  const list = Object.values(stations).sort((a, b) => a.name.localeCompare(b.name, 'zh-TW') || a.device.localeCompare(b.device));
  const merged = useMemo(() => mergeStationHere(
    local.pack.here.map((h) => h.a),
    new Map(local.pack.roster.map((r) => [Number(r.s), r.id])),
    Object.values(local.stations ?? {}),
  ), [local.pack, local.stations]);
  const key = local.pack.syncKey;

  async function take(raw: string): Promise<void> {
    if (!key || busy.current) return;
    busy.current = true;
    try {
      const snap = await readStationSync(key, local.pack.event.code, raw);
      if ('error' in snap) { setNote({ ok: false, text: snap.error }); return; }
      let placed = false;
      const saved = await change((prev) => { const next = placeSnapshot(prev, snap); placed = next !== null; return next; });
      // 沒有寫進這台：不能說收下了。貼上的文字留著，可以再試
      if (!saved) { setNote({ ok: false, text: '沒有存進這台裝置，請再試一次。' }); return; }
      const stale = snap.rosterVersion !== local.pack.event.rosterVersion ? '（這一站的名單版本和這台不同，對不到的人會略過。）' : '';
      setNote(placed
        ? { ok: true, text: `已收下「${snap.name}」的第 ${snap.n} 份：已報到 ${snap.ids.length} 人。${stale}` }
        : { ok: true, text: `「${snap.name}」已經有同一份或更新的一份（第 ${stations[snap.device]?.n ?? snap.n} 份），沒有更換。` });
      setText('');
      setScanning(false);
    } catch {
      setNote({ ok: false, text: '沒有讀成功，請再試一次。' });
    } finally {
      busy.current = false;
    }
  }

  if (!key) {
    return <p className="muted" style={{ margin: 0 }} data-testid="station-sync-nokey">這台存的離線資料沒有報到站同步用的金鑰，要在有網路時更新一次離線資料才能收同步碼。</p>;
  }
  return (
    <div className="stack station-sync" data-testid="station-sync" data-here={merged.here.size} data-stations={list.length}>
      <h3 style={{ margin: 0, fontSize: 16 }}>報到站同步</h3>
      <p style={{ margin: 0 }} data-testid="station-sync-total">
        這台認定已報到 <strong>{merged.here.size}</strong> 人（伺服器最後的狀態 {local.pack.here.length} 人{list.length > 0 && `，各站同步多 ${merged.added} 人`}{merged.removed > 0 && `、報到站取消 ${merged.removed} 人`}）。
        {merged.walkIns > 0 && ` 另有 ${merged.walkIns} 位報到站現場新增的來賓還沒上傳。`}
      </p>
      {merged.unknown > 0 && <p className="warn" role="status" style={{ margin: 0 }} data-testid="station-sync-unknown">有 {merged.unknown} 人在報到站的名單上，但這台的名單裡沒有（名單版本不同），沒有算進去。</p>}
      <p className="muted" style={{ margin: 0 }}>請各報到站按「產生同步碼」，在這裡掃它的 QR；掃不到就貼上文字，或匯入報到站匯出的同步檔。同一站後來的一份會取代先前的。</p>
      {scanning && <Scanner onScan={(t) => { if (!looksLikeSyncCode(t)) { setNote({ ok: false, text: '這不是同步碼。請掃報到站「產生同步碼」顯示的 QR。' }); return true; } void take(t); return true; }} />}
      <div className="row">
        <button onClick={() => { setNote(null); setScanning((v) => !v); }} data-testid="station-sync-scan">{scanning ? '關閉鏡頭' : '掃同步碼'}</button>
      </div>
      <label>匯入報到站匯出的同步檔
        <input type="file" accept="application/json,.json" data-testid="station-sync-file"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void f.text().then(take, () => setNote({ ok: false, text: '檔案讀不出來。' })); }} />
      </label>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void take(text); }}>
        <label>或貼上同步碼的文字
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} data-testid="station-sync-text" />
        </label>
        <div className="row"><button disabled={!text.trim()} data-testid="station-sync-add">加入</button></div>
      </form>
      {note && <p className={note.ok ? 'notice' : 'error'} role={note.ok ? 'status' : 'alert'} style={{ margin: 0 }} data-testid="station-sync-note">{note.text}</p>}
      {list.length > 0 && (
        <ul className="station-sync-list" data-testid="station-sync-list">
          {list.map((s) => (
            <li key={s.device} data-testid="station-sync-row" data-n={s.n}>
              <span><strong>{s.name}</strong>：第 {s.n} 份（{clock(s.at)}，{s.via === 'file' ? '同步檔' : '同步碼'}），已報到 {s.ids.length} 人{s.walkIns.length > 0 && `、現場新增 ${s.walkIns.length} 位`}</span>
              {removing === s.device ? (
                <span className="row">
                  <button className="danger" onClick={() => { setRemoving(null); void change((prev) => { const { [s.device]: _gone, ...rest } = prev; return rest; }); }}>確定移除</button>
                  <button onClick={() => setRemoving(null)}>先不要</button>
                </span>
              ) : <button onClick={() => setRemoving(s.device)}>移除</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
