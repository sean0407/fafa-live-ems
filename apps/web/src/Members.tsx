import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, api } from './supabase';
import { useAsync } from './hooks';
import { Help } from './Help';

type Role = 'owner' | 'member';
type Right = 'edit' | 'live' | 'undo';
interface Member { userId: string; email: string | null; role: Role; /** 更新途中舊版伺服器還沒有這一欄 */ rights?: Record<Right, boolean>; joinedAt: string; you: boolean }
interface Invite { id: string; email: string; expiresAt: string }
interface Data { role: Role; members: Member[]; invites: Invite[] }
/** 還開著的入口：不綁個人的報到站連結、配對好的舞台 */
interface OpenAccess { event: string; name: string; links: string[]; stages: number }

const ROLE_LABEL: Record<Role, string> = { owner: '擁有者', member: '成員' };
/** 三個開關（AC-ONE-14）：適用公司的所有活動 */
const RIGHTS: [Right, string][] = [['edit', '改設定'], ['live', '控制現場'], ['undo', '退回並清除']];
const day = (iso: string) => new Date(iso).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' });

/** 成員管理：擁有者可以邀請、移除、改角色；成員只能看名單與離開。 */
export function Members({ onLeft }: { onLeft: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [email, setEmail] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState<OpenAccess[]>([]);
  const { error, busy, run } = useAsync();
  const load = useCallback(() => run(async () => setData(await api<Data>('/members'))), [run]);
  useEffect(() => { void load(); }, [load]);

  const act = (fn: () => Promise<void>) => run(async () => { setNotice(''); setConfirming(null); await fn(); setData(await api<Data>('/members')); });

  function invite(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      await api('/invites', { method: 'POST', body: JSON.stringify({ email }) });
      setNotice(`已邀請 ${email}。系統不會寄信，請通知對方用這個 Email 登入後台，登入後就會看到邀請。`);
      setEmail('');
    });
  }

  function remove(m: Member) {
    void act(async () => {
      const r = await api<{ notClosed: number; open?: OpenAccess[] }>(`/members/${m.userId}`, { method: 'DELETE' });
      setNotice(r.notClosed > 0
        ? `已移除 ${m.email ?? '這位成員'}。有 ${r.notClosed} 場活動的控台暫時通知不到，他開著的控台最晚 1 分鐘內會被切斷。`
        : `已移除 ${m.email ?? '這位成員'}。他開著的後台與控台最晚 1 分鐘內會失效。`);
      setOpen(r.open ?? []);
    });
  }

  function setRight(m: Member, key: Right, on: boolean) {
    void act(async () => {
      const r = await api<{ freed: number; offline: number; notTold: number }>(`/members/${m.userId}/rights`, { method: 'PUT', body: JSON.stringify({ ...m.rights!, [key]: on }) });
      const name = m.email ?? '這位成員';
      setNotice([`${name} ${on ? '可以' : '不能再'}${RIGHTS.find(([k]) => k === key)![1]}了。`,
        r.freed > 0 && `他正在主控的 ${r.freed} 場已經收回，其他人可以按「由這台主控」。他的電腦如果正斷網進行，回來後的紀錄要到「對帳」確認。`,
        r.notTold > 0 && `有 ${r.notTold} 場的現場暫時通知不到，請到那一場的控台按「由這台主控」。`,
        r.offline > 0 && `有 ${r.offline} 場正在離線進行，要等那台電腦回到線上才會收回。`].filter(Boolean).join(''));
    });
  }

  /** 停用這些活動的報到站連結與配對的舞台 */
  function closeOpen() {
    void act(async () => {
      for (const ev of open) for (const link of ev.links) {
        await api(`/events/${ev.event}/staff-links/${link}`, { method: 'DELETE' }).catch((e: unknown) => {
          // 已經被別人停用了：當作完成，繼續停用剩下的
          if (!(e instanceof ApiError) || e.status !== 404) throw e;
        });
        // 停用一個拿掉一個：中途失敗時，再按只做剩下的
        setOpen((now) => now.map((x) => (x.event === ev.event ? { ...x, links: x.links.filter((l) => l !== link) } : x)).filter((x) => x.links.length > 0 || x.stages > 0));
      }
      setOpen([]);
      setNotice('報到站連結都停用了。要繼續報到，請到各活動的報到頁建立新的連結。');
    });
  }

  function leave() {
    void run(async () => {
      await api('/members/leave', { method: 'POST' });
      onLeft();
    });
  }

  if (!data) return error
    ? <div className="stack"><p className="error" role="alert" style={{ margin: 0 }}>{error}</p><div className="row"><button onClick={() => void load()}>再試一次</button></div></div>
    : <p className="muted" role="status">載入中…</p>;
  const owner = data.role === 'owner';
  const owners = data.members.filter((m) => m.role === 'owner').length;

  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {open.length > 0 && (
        <div className="warn stack" role="region" aria-label="還開著的入口" data-testid="open-access">
          <strong>他如果記得報到站的連結和 PIN，還是進得去</strong>
          <ul style={{ margin: 0, paddingInlineStart: '1.2em' }}>
            {open.map((ev) => (
              <li key={ev.event} style={{ overflowWrap: 'anywhere' }}>{ev.name}：{[ev.links.length > 0 ? `${ev.links.length} 個報到站連結` : '', ev.stages > 0 ? `${ev.stages} 台配對的舞台（在控台解除）` : ''].filter(Boolean).join('、')}</li>
            ))}
          </ul>
          <div className="row">
            {open.some((ev) => ev.links.length > 0) && <button className="danger" disabled={busy} onClick={closeOpen}>停用全部報到站連結</button>}
            <button disabled={busy} onClick={() => setOpen([])}>先不用</button>
          </div>
          {open.some((ev) => ev.links.length > 0) && <span className="muted">停用後，正在用的報到站也會登出。</span>}
        </div>
      )}
      <section className="card stack">
        <h2 style={{ margin: 0 }}>成員（{data.members.length} 人） <Help label="成員權限說明">擁有者可以邀請與移除成員、查看操作紀錄；成員能做什麼看下面三個開關，只有擁有者能改，適用公司的所有活動。改設定：名單、獎項、外觀。控制現場：切換彩排與正式、抽獎、問答、換大螢幕。退回並清除：把正式活動退回設定，報到和得獎一起清掉。</Help></h2>
        <ul className="list">
          {data.members.map((m) => (
            <li key={m.userId} data-testid="member-row">
              <div className="list-main">
                <span>{m.email ?? '（帳號已刪除）'}{m.you && <span className="tag">你</span>}</span>
                <span className="muted">{ROLE_LABEL[m.role]}・{day(m.joinedAt)} 加入</span>
                {m.rights && m.role === 'member' && (
                  <fieldset className="plain member-rights" disabled={!owner || busy}>
                    <legend className="sr-only">{m.email ?? '這位成員'}可以做什麼</legend>
                    {RIGHTS.map(([k, label]) => <label key={k} className="check"><input type="checkbox" checked={m.rights![k]} onChange={(e) => setRight(m, k, e.target.checked)} data-testid={`right-${k}`} />{label}</label>)}
                  </fieldset>
                )}
              </div>
              {owner && !m.you && (
                <div className="row">
                  {confirming === m.userId ? (
                    <>
                      <button className="danger" disabled={busy} onClick={() => remove(m)}>確定移除</button>
                      <button disabled={busy} onClick={() => setConfirming(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <button disabled={busy} onClick={() => void act(() => api(`/members/${m.userId}`, { method: 'PATCH', body: JSON.stringify({ role: m.role === 'owner' ? 'member' : 'owner' }) }))}>
                        {m.role === 'owner' ? '改為成員' : '設為擁有者'}
                      </button>
                      <button disabled={busy} onClick={() => setConfirming(m.userId)}>移除</button>
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      {owner && (
        <form className="card stack" onSubmit={invite}>
          <h2 style={{ margin: 0 }}>邀請成員</h2>
          <label>對方的 Email<input type="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          <p className="muted" style={{ margin: 0 }}>系統不會寄信。邀請 14 天內有效，對方用這個 Email 登入後台就會看到。</p>
          <button className="primary" disabled={busy}>邀請</button>
        </form>
      )}

      {owner && data.invites.length > 0 && (
        <section className="card stack">
          <h2 style={{ margin: 0 }}>等待接受的邀請</h2>
          <ul className="list">
            {data.invites.map((i) => (
              <li key={i.id} data-testid="invite-row">
                <div className="list-main">
                  <span>{i.email}</span>
                  <span className="muted">{day(i.expiresAt)} 到期</span>
                </div>
                <button disabled={busy} onClick={() => void act(() => api(`/invites/${i.id}`, { method: 'DELETE' }))}>撤回</button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card stack">
        <h2 style={{ margin: 0 }}>離開組織</h2>
        {owner && owners <= 1 ? (
          <p className="muted" style={{ margin: 0 }}>你是唯一的擁有者。要離開的話，請先把另一位成員設為擁有者。</p>
        ) : confirming === 'leave' ? (
          <div className="row">
            <button className="danger" disabled={busy} onClick={leave}>確定離開</button>
            <button disabled={busy} onClick={() => setConfirming(null)}>取消</button>
          </div>
        ) : (
          <div className="row">
            <button disabled={busy} onClick={() => setConfirming('leave')}>離開這個組織</button>
            <span className="muted">離開後就看不到這個組織的活動，要再加入得請擁有者重新邀請。</span>
          </div>
        )}
      </section>
    </>
  );
}
