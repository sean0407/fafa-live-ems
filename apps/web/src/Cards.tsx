import './cards.css';
import { useEffect, useState } from 'react';
import { CATEGORY_LABELS, type Category } from '@fafa/core';
import { api } from './supabase';
import { Qr } from './Qr';

interface Card { id: string; name: string; employeeNo: string | null; department: string | null; table: string | null; category: Category; link: string }
interface Batch { eventName: string; more: boolean; cards: Card[] }

/** A4 一頁幾張（2 欄 × 5 列） */
const PER_PAGE = 10;
/** 名字越長字越小，最長 100 個字也放得進卡片。 */
const nameSize = (name: string) => (name.length <= 6 ? 's' : name.length <= 14 ? 'm' : name.length <= 30 ? 'l' : 'xl');

/**
 * 座位卡（AC-CHK-02）：一批最多 300 張，A4 一頁 10 張，直接用瀏覽器列印或存成 PDF。
 * 用系統字型，罕見字也印得出來。網址：/app/cards/{活動}?by=table|department&key=…（none=1 是沒填的那一組）&page=…
 */
export function Cards({ eventId }: { eventId: string }) {
  const [data, setData] = useState<Batch | null>(null);
  const [error, setError] = useState('');
  const params = new URLSearchParams(location.search);
  const by = params.get('by') === 'department' ? 'department' : 'table';
  const none = params.get('none') === '1';
  const key = params.get('key') ?? '';
  const page = Math.max(0, Number(params.get('page') ?? '0') || 0);
  const unit = by === 'table' ? '桌次' : '部門';
  const group = none ? `沒有填${unit}` : key;

  useEffect(() => {
    const query = new URLSearchParams({ by, page: String(page), ...(none ? { none: '1' } : { key }) });
    api<Batch>(`/events/${eventId}/cards?${query.toString()}`).then(setData, (e: Error) => setError(e.message));
  }, [eventId, by, none, key, page]);
  useEffect(() => { if (data) document.title = `座位卡－${data.eventName}－${group}`; }, [data, group]);

  if (error) return <main className="page"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="page"><p className="muted" role="status">正在準備座位卡…</p></main>;

  return (
    <main className="cards-page">
      <header className="cards-bar card stack">
        <h1 style={{ margin: 0, fontSize: 20 }}>座位卡：{group}{page > 0 ? `（第 ${page + 1} 批）` : ''}</h1>
        <p className="muted" style={{ margin: 0 }}>
          {data.eventName}・這一批 <span data-testid="card-count">{data.cards.length}</span> 張{data.more ? '，後面還有（回後台開下一批）' : ''}。A4 一頁 10 張；列印時紙張選 A4、邊界選「預設」，也可以選「另存為 PDF」。
        </p>
        <div className="row"><button className="primary" disabled={data.cards.length === 0} onClick={() => window.print()}>列印</button></div>
      </header>
      {data.cards.length === 0 ? <p className="muted cards-bar">這一組沒有人。</p> : (
        <div className="sheet" data-testid="card-sheet">
          {/* 十張一頁：列印時每一頁自己換頁，不靠瀏覽器猜在哪裡斷 */}
          {Array.from({ length: Math.ceil(data.cards.length / PER_PAGE) }, (_, p) => (
            <div key={p} className="sheet-page" data-testid="sheet-page">
              {data.cards.slice(p * PER_PAGE, (p + 1) * PER_PAGE).map((c) => (
                <article key={c.id} className="seat-card" data-testid="seat-card">
                  <div className="seat-text">
                    <span className="seat-event">{data.eventName}</span>
                    <strong className="seat-name" data-size={nameSize(c.name)}>{c.name}</strong>
                    <span className="seat-meta">
                      {[c.department, c.employeeNo, c.category !== 'employee' ? CATEGORY_LABELS[c.category] : null].filter(Boolean).join('・')}
                    </span>
                    {c.table && <span className="seat-table" data-long={c.table.length > 8 || undefined}>桌次 <strong>{c.table}</strong></span>}
                  </div>
                  <div className="seat-qr">
                    <Qr text={c.link} label={`${c.name} 的個人 QR`} />
                    <span>報到與互動請掃我</span>
                  </div>
                </article>
              ))}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
