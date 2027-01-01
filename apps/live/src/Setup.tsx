import { useEffect, useRef, useState } from 'react';
import type { PublicLook } from '@fafa/core';
import { later } from '../../web/src/later';
import type { SetupFocus, SetupPart } from '../../web/src/console-setup';
import { supabase } from './token';
import type { WorkTab } from './Work';

export type { SetupFocus, SetupPart };
const PARTS: readonly WorkTab[] = ['draw', 'quiz', 'intro', 'party', 'music'] satisfies SetupPart[];
/** 這個分頁有沒有可以改的內容 */
export const setupPart = (tab: WorkTab): SetupPart | null => (PARTS.includes(tab) ? (tab as SetupPart) : null);

// 編輯用的程式用到才下載；登入沿用控台這一份，組織由活動決定（不看後台上次選的是哪一個）
const Panels = later(async () => {
  const [page, api] = await Promise.all([import('../../web/src/console-setup'), import('../../web/src/supabase')]);
  api.shareLogin(supabase);
  return page.SetupPanels;
}, '編輯區沒有載入成功。請確認網路；畫面上有「更新」時先按「更新」，沒有就按「重新整理」。控場不受影響。');

/** 改到存成了（任何一種設定）：控台的清單要重讀 */
const SAVED = 'fafa:saved';

/** 中間的編輯區（AC-ONE-05、16）：沒有連線時不能存，先鎖起來；填到一半的留著。 */
export function SetupArea({ part, online, saved, ...rest }: { eventId: string; eventName: string; look: PublicLook; part: SetupPart | null; focus: SetupFocus | null; refresh: number; closed: boolean; online: boolean; saved: () => void }) {
  // 第一次要用、而且有網路才載入：斷線時按到不會留下一個載入失敗
  const [used, setUsed] = useState(false);
  if (part && online && !used) setUsed(true);
  const done = useRef(saved);
  done.current = saved;
  useEffect(() => {
    if (!used) return;
    const on = () => done.current();
    window.addEventListener(SAVED, on);
    return () => window.removeEventListener(SAVED, on);
  }, [used]);
  return (
    <section className="con-setup" hidden={!part} aria-label="修改內容" data-testid="setup-area">
      {!online && <p className="warn" role="status" style={{ margin: 0 }} data-testid="setup-offline">現在沒有連線，連上才能修改。控場不受影響。</p>}
      {used && <fieldset className="plain" disabled={!online}><Panels {...rest} part={part} /></fieldset>}
    </section>
  );
}
