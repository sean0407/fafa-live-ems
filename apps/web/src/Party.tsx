import { useEffect, useState } from 'react';
import { PARTY_KINDS, PARTY_NAMES } from '@fafa/core/party';
import { TEAM_GAMES, TEAM_GAME_NAMES, type TeamGame } from '@fafa/core/quiz';
import { later } from './later';
import type { TaskBank } from './TaskList';
import { api } from './supabase';
import { useAsync } from './hooks';
import { Help } from './Help';

const TaskList = later(() => import('./TaskList').then((m) => m.TaskList));

interface Setup { on: boolean; locked: boolean; /** 不用手機的遊戲的清單 */ banks?: (TaskBank & { game: TeamGame })[] }

/** 團康遊戲的開關（AC-GAM-01）：預設關，打開後控台才有「遊戲」分頁。大螢幕與手機不會出現「測試」。 */
export function PartyPanel({ eventId, active, closed }: { eventId: string; active: boolean; closed: boolean }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const { error, busy, run } = useAsync();
  const base = `/events/${eventId}/party`;
  useEffect(() => { if (active) void run(async () => setSetup(await api<Setup>(base))); }, [eventId, active]);
  return (
    <section className="card stack" data-testid="party-setup">
      <h2 style={{ margin: 0 }}>團康遊戲（測試） <Help label="團康遊戲說明">打開後，控台會多一個「遊戲（測試）」分頁，賓客用報到的那支手機玩，不用下載。「測試」只有你和控台看得到，大螢幕和賓客的手機不會出現。第一次用之前，請先找幾個人彩排一次。</Help></h2>
      {setup && (
        <>
          <div className="seg" role="group" aria-label="團康遊戲" style={{ justifySelf: 'start' }}>
            {([[false, '關閉'], [true, '打開']] as const).map(([on, t]) => (
              <button key={t} type="button" aria-pressed={setup.on === on} disabled={closed || busy || setup.locked} data-testid={on ? 'party-on' : 'party-off'}
                onClick={() => { if (setup.on !== on) void run(async () => setSetup(await api<Setup>(base, { method: 'PUT', body: JSON.stringify({ on }) }))); }}>{t}</button>
            ))}
          </div>
          {setup.locked && <p className="muted" style={{ margin: 0 }}>彩排用的是正式活動的設定，請回到正式活動修改。</p>}
          <p style={{ margin: 0 }}>可以玩：{[...PARTY_KINDS.map((k) => PARTY_NAMES[k]), ...TEAM_GAMES.map((k) => TEAM_GAME_NAMES[k])].join('、')}</p>
          {setup.on && setup.banks?.map((b) => <TaskList key={b.game} eventId={eventId} bank={b} closed={closed} saved={async () => setSetup(await api<Setup>(base))} />)}
        </>
      )}
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
    </section>
  );
}
