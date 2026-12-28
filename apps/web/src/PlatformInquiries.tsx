import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './supabase';
import { useAsync } from './hooks';

// 平台後台的「洽詢」：官網線上洽詢表單留下的資料。結案或刪除時，聯絡資料馬上清掉，救不回來，所以都先問一次。

type Status = 'new' | 'contacted' | 'closed';
interface Row { id: string; created_at: string; status: Status; name: string | null; company: string | null; email: string | null; phone: string | null; people: number | null; event_date: string | null; message: string | null; notified: boolean }
type Mail = 'none' | 'bad' | 'ready';

const LABEL: Record<Status, string> = { new: '未處理', contacted: '已聯絡', closed: '結案' };
const LIST_CAP = 500;
const WRAP = { overflowWrap: 'anywhere' } as const;
const time = (iso: string) => new Date(iso).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function PlatformInquiries() {
  const [data, setData] = useState<{ inquiries: Row[]; fresh: number } | null>(null);
  const rows = data?.inquiries;
  const [mail, setMail] = useState<Mail | null>(null);
  const [notice, setNotice] = useState('');
  const [asking, setAsking] = useState<{ id: string; to: 'closed' | 'deleted' } | null>(null);
  const { error, busy, run } = useAsync();
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'center' }); }, [error]);

  const load = useCallback(async () => {
    try {
      setData(await api<{ inquiries: Row[]; fresh: number }>('/platform/inquiries'));
    } catch (e) {
      // 權限被撤銷或換了帳號：畫面上不留個資
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) { setData(null); setAsking(null); }
      throw e;
    }
  }, []);
  useEffect(() => {
    void run(load);
    void api<{ setup: Mail }>('/platform/alerts/inquiry-mail').then((r) => setMail(r.setup), () => undefined);
  }, [run, load]);

  const change = (id: string, status: Status | 'deleted', done: string) => run(async () => {
    setNotice('');
    try {
      await api(`/platform/inquiries/${id}`, { method: 'POST', body: JSON.stringify({ status }) });
      // 先照結果改畫面：接下來重讀失敗時，已經清掉的聯絡資料也不會還留在畫面上
      setData((d) => d && {
        fresh: d.fresh + (status === 'new' ? 1 : 0) - (d.inquiries.some((r) => r.id === id && r.status === 'new') ? 1 : 0),
        inquiries: status === 'deleted' ? d.inquiries.filter((r) => r.id !== id)
          : d.inquiries.map((r) => (r.id !== id ? r : status === 'closed' ? { ...r, status, name: null, company: null, email: null, phone: null, message: null } : { ...r, status })),
      });
      setNotice(done);
    } finally {
      setAsking(null);
      // 失敗也重讀一次：可能別人剛處理過
      await load();
    }
  });

  const open = rows?.filter((r) => r.status !== 'closed') ?? [];
  const closed = rows?.filter((r) => r.status === 'closed') ?? [];

  const item = (r: Row) => (
    <li key={r.id} className="stack" aria-label={`${r.name ?? '已結案'} 的洽詢`} style={{ borderTop: '1px solid var(--line, #ddd)', paddingTop: 8 }} data-testid="inquiry">
      {r.status === 'closed' ? (
        <span style={WRAP}>{r.people?.toLocaleString('en-US')} 人{r.event_date ? `｜活動日 ${r.event_date}` : ''}｜{time(r.created_at)} 送出</span>
      ) : (
        <>
          <strong style={WRAP}>{r.name}{r.company ? `｜${r.company}` : ''}（{LABEL[r.status]}）</strong>
          <span style={WRAP}>{r.people?.toLocaleString('en-US')} 人{r.event_date ? `｜活動日 ${r.event_date}` : '｜日期沒填'}｜{time(r.created_at)} 送出</span>
          <span style={WRAP}>
            {r.email && <a href={`mailto:${encodeURIComponent(r.email).replace('%40', '@')}`} className="tap">{r.email}</a>}{r.email && r.phone ? '　' : ''}
            {r.phone && <a href={`tel:${r.phone.replace(/#.*$/, '').replace(/[^+\d]/g, '')}`} className="tap">{r.phone}</a>}
          </span>
          {r.message && <span style={{ ...WRAP, whiteSpace: 'pre-wrap' }}>{r.message}</span>}
        </>
      )}
      {asking?.id === r.id ? (
        <div className="warn stack" role="alertdialog" aria-label={asking.to === 'closed' ? '確認結案' : '確認刪除'}>
          <span style={WRAP}>{asking.to === 'closed'
            ? '結案會馬上清掉姓名、聯絡方式和內容，只留人數與日期，救不回來。要留的先抄下來。'
            : '刪除這一筆？救不回來。'}</span>
          <div className="row">
            <button className="danger" disabled={busy} onClick={() => void change(r.id, asking.to, asking.to === 'closed' ? '已結案，聯絡資料已清掉。' : '已刪除。')}>{asking.to === 'closed' ? '確定結案' : '確定刪除'}</button>
            <button disabled={busy} autoFocus onClick={() => setAsking(null)}>先不要</button>
          </div>
        </div>
      ) : (
        <div className="row">
          {r.status === 'new' && <button className="primary" disabled={busy} onClick={() => void change(r.id, 'contacted', '已標成已聯絡。')}>標成已聯絡</button>}
          {r.status === 'contacted' && <button disabled={busy} onClick={() => void change(r.id, 'new', '已改回未處理。')}>改回未處理</button>}
          {r.status !== 'closed' && <button disabled={busy} onClick={() => setAsking({ id: r.id, to: 'closed' })}>結案…</button>}
          <button disabled={busy} onClick={() => setAsking({ id: r.id, to: 'deleted' })}>刪除…</button>
        </div>
      )}
    </li>
  );

  return (
    <section className="card stack" data-testid="platform-inquiries">
      <h2 style={{ margin: 0 }}>洽詢{rows ? `（${data!.fresh.toLocaleString('en-US')} 筆未處理）` : ''}</h2>
      {error && <p className="error" role="alert" ref={errorRef} style={{ margin: 0 }}>{error}</p>}
      {notice && <p className="notice" role="status" style={{ margin: 0 }}>{notice}</p>}
      {mail === 'none' && <p className="muted" style={{ margin: 0 }} data-testid="inquiry-mail">Email 通知還沒設定，有新洽詢要自己來這裡看。</p>}
      {mail === 'bad' && <p className="error" style={{ margin: 0 }} data-testid="inquiry-mail">Email 通知的設定有誤，現在寄不出去。請重新設定。</p>}
      {rows && open.length === 0 && <p className="muted" style={{ margin: 0 }}>沒有要處理的洽詢。</p>}
      {rows && rows.length >= LIST_CAP && <p className="warn-text" style={{ margin: 0 }}>只列出 {LIST_CAP} 筆，未處理的從最早的開始列。請先結案或刪除處理完的，後面的才會出現。</p>}
      {open.length > 0 && <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>{open.map(item)}</ul>}
      {closed.length > 0 && (
        <details>
          <summary className="tap">已結案（{closed.length}）</summary>
          <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>{closed.map(item)}</ul>
        </details>
      )}
    </section>
  );
}
