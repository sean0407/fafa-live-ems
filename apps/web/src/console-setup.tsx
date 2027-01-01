import { useState, type ComponentType } from 'react';
import type { PublicLook } from '@fafa/core';
import './admin.css';
import { IntrosPanel } from './Intros';
import { MusicPanel } from './Music';
import { PartyPanel } from './Party';
import { PrizesPanel } from './Prizes';
import { QuizPanel } from './Quiz';

// 控台中間的編輯區（AC-ONE-05）：和後台用同一份元件，不另外寫一套。控台用到才下載，不放進離線包。

export type SetupPart = 'draw' | 'quiz' | 'intro' | 'party' | 'music';
/** 從流程點過來的那一項；n 每按一次加一，同一項再按一次也算 */
export interface SetupFocus { n: number; part: SetupPart; id: string }

export function SetupPanels({ eventId, eventName, look, part, focus, refresh, closed }: { eventId: string; eventName: string; look: PublicLook; /** 現在看的那一塊；null 是整個藏起來 */ part: SetupPart | null; focus: SetupFocus | null; /** 換了就安靜重讀清單 */ refresh: number; closed: boolean }) {
  // 看過的留著：換去別的環節再回來，填到一半的還在
  const [seen, setSeen] = useState<SetupPart[]>([]);
  if (part && !seen.includes(part)) setSeen([...seen, part]);
  const at = (p: SetupPart) => (focus?.part === p ? focus : null);
  const common = { eventId, eventName, look, closed, refresh };
  const draw = (p: SetupPart) => {
    switch (p) {
      case 'draw': return <PrizesPanel {...common} focus={at(p)} />;
      case 'quiz': return <QuizPanel {...common} focus={at(p)} />;
      case 'intro': return <IntrosPanel {...common} focus={at(p)} />;
      case 'party': return <PartyPanel eventId={eventId} active={part === p} closed={closed} />;
      case 'music': return <MusicPanel eventId={eventId} active={part === p} closed={closed} />;
    }
  };
  return <div className="adm con-edit">{seen.map((p) => <div key={p} hidden={part !== p} data-testid={`edit-${p}`}>{draw(p)}</div>)}</div>;
}
export type SetupPanelsType = ComponentType<Parameters<typeof SetupPanels>[0]>;
