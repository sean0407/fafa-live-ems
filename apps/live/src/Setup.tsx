import { useEffect, useRef, useState } from 'react';
import type { PublicLook } from '@fafa/core';
import { later } from '../../web/src/later';
import type { SetupFocus, SetupPart } from '../../web/src/console-setup';
import type { PrepFocus, PrepPart } from '../../web/src/console-prep';
import { supabase } from './token';
import type { WorkTab } from './Work';

export type { PrepFocus, PrepPart, SetupFocus, SetupPart };
const PARTS: readonly WorkTab[] = ['draw', 'quiz', 'intro', 'party', 'music'] satisfies SetupPart[];
/** 這個分頁有沒有可以改的內容 */
export const setupPart = (tab: WorkTab): SetupPart | null => (PARTS.includes(tab) ? (tab as SetupPart) : null);

/** 「準備」的四塊（AC-ONE-06）：控台的分頁代號前面加 prep- */
export const PREP: readonly [PrepPart, string][] = [['roster', '名單'], ['seats', '座位'], ['checkin', '報到'], ['look', '外觀']];
export const prepPart = (tab: WorkTab): PrepPart | null => PREP.find(([k]) => tab === `prep-${k}`)?.[0] ?? null;

const FAILED = '編輯區沒有載入成功。請確認網路；畫面上有「更新」時先按「更新」，沒有就按「重新整理」。控場不受影響。';
// 編輯用的程式用到才下載；登入沿用控台這一份，組織由活動決定（不看後台上次選的是哪一個）
const Panels = later(async () => {
  const [page, api] = await Promise.all([import('../../web/src/console-setup'), import('../../web/src/supabase')]);
  api.shareLogin(supabase);
  return page.SetupPanels;
}, FAILED);
const Prep = later(async () => {
  const [page, api] = await Promise.all([import('../../web/src/console-prep'), import('../../web/src/supabase')]);
  api.shareLogin(supabase);
  return page.PrepPanels;
}, FAILED);

/** 改到存成了（任何一種設定）：控台的清單要重讀 */
export const SAVED = 'fafa:saved';

/** 中間的編輯區（AC-ONE-05、16）：沒有連線時不能存，先鎖起來；填到一半的留著。 */
export function SetupArea({ locked, part, prep, prepFocus, onStatus, onLook, online, saved, refused, ...rest }: { /** 這個人不能改設定：看得到內容，改不了 */ locked: boolean; /** 沒有權限了：名單不留在畫面上 */ refused: boolean; prep: PrepPart | null; prepFocus: PrepFocus | null; onStatus: () => void; onLook: () => void; eventId: string; eventName: string; look: PublicLook; part: SetupPart | null; focus: SetupFocus | null; refresh: number; closed: boolean; online: boolean; saved: () => void }) {
  // 第一次要用、而且有網路才載入：斷線時按到不會留下一個載入失敗
  const [used, setUsed] = useState(false);
  if (part && online && !used) setUsed(true);
  const [prepUsed, setPrepUsed] = useState(false);
  if (prep && online && !prepUsed) setPrepUsed(true);
  const done = useRef(saved);
  done.current = saved;
  useEffect(() => {
    if (!used && !prepUsed) return;
    const on = () => done.current();
    window.addEventListener(SAVED, on);
    return () => window.removeEventListener(SAVED, on);
  }, [used, prepUsed]);
  // 窄螢幕上按的那顆按鈕會跟著收起來：焦點移到打開的這一塊，用鍵盤的人不會掉回最上面。剛打開頁面、還沒按過東西時不動
  const box = useRef<HTMLElement>(null);
  const pressed = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const on = (e: FocusEvent) => { pressed.current = e.target as HTMLElement; };
    document.addEventListener('focusin', on);
    return () => document.removeEventListener('focusin', on);
  }, []);
  const open = part ?? prep;
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => { if (pressed.current && !pressed.current.getClientRects().length) box.current?.focus(); }, 60);
    return () => clearTimeout(t);
  }, [open]);
  return (
    <section ref={box} tabIndex={-1} className="con-setup" hidden={!part && !prep} aria-label="修改內容" data-testid="setup-area">
      {!online && <p className="warn" role="status" style={{ margin: 0 }} data-testid="setup-offline">現在沒有連線，連上才能修改。控場不受影響。</p>}
      {locked && <p className="warn" role="status" style={{ margin: 0 }} data-testid="setup-locked">你可以看，不能改設定。要修改，請擁有者到後台「成員」頁打開「改設定」。</p>}
      {(used || prepUsed) && (
        <fieldset className="plain" disabled={!online || locked} inert={!online || locked}>
          {used && <Panels {...rest} part={part} />}
          {prepUsed && !refused && <Prep eventId={rest.eventId} part={prep} focus={prepFocus} refresh={rest.refresh} closed={rest.closed} onStatus={onStatus} onLook={onLook} />}
        </fieldset>
      )}
    </section>
  );
}

/** 左邊流程上方的「準備」。正式進行中收成一列，按了才打開（D11）。 */
export function PrepBlock({ tab, live, notes, onPick }: { tab: WorkTab; live: boolean; /** 還沒正式開始時的進度 */ notes: Partial<Record<PrepPart, string>>; onPick: (p: PrepPart) => void }) {
  const on = prepPart(tab);
  const list = (
    <div className="prep-list">
      {PREP.map(([k, label]) => (
        <button key={k} type="button" aria-pressed={on === k} data-testid={`prep-${k}`} onClick={() => onPick(k)}><strong>{label}</strong>{notes[k] && <span>{notes[k]}</span>}</button>
      ))}
    </div>
  );
  if (live) return <details className="prep" data-testid="prep-block"><summary>準備</summary>{list}</details>;
  return <section className="prep" aria-label="準備" data-testid="prep-block"><h2>準備</h2>{list}</section>;
}
