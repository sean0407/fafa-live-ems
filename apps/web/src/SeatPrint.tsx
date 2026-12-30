import '@fafa/ui/seat-map.css';
import './seat-print.css';
import { createElement, useEffect, useState, type ReactElement } from 'react';
import type { SeatMap } from '@fafa/core/seats';
import { seatMapWith } from '@fafa/ui/seat-map';
import { api } from './supabase';

const View = seatMapWith(createElement as unknown as (type: string, props: Record<string, unknown> | null, ...children: unknown[]) => ReactElement);


interface Person { name: string; department: string | null; table: string | null; seat: string | null }
interface Sheet { eventName: string; map: SeatMap | null; image: string | null; people: Person[] }

/** 照筆畫排，和一般的簽到簿一樣；瀏覽器不支援筆畫排序時用它自己的中文順序。 */
const byName = new Intl.Collator('zh-Hant-TW-u-co-stroke-kn-true');

/** 入口張貼（AC-SEA-01）：第一頁整張座位圖，後面照姓名找桌次。網址：/app/seats/{活動} */
export function SeatPrint({ eventId }: { eventId: string }) {
  const [data, setData] = useState<Sheet | null>(null);
  const [error, setError] = useState('');
  const [dept, setDept] = useState(true);
  useEffect(() => { api<Sheet>(`/events/${eventId}/seats/print`).then((d) => setData({ ...d, people: [...d.people].sort((a, b) => byName.compare(a.name, b.name)) }), (e: Error) => setError(e.message)); }, [eventId]);
  useEffect(() => { if (data) document.title = `入口座位圖－${data.eventName}`; }, [data]);
  if (error) return <main className="page"><p className="error" role="alert">{error}</p></main>;
  if (!data) return <main className="page"><p className="muted" role="status">正在準備座位圖…</p></main>;
  return (
    <main className="seat-print">
      <header className="seat-print-bar card stack">
        <h1 style={{ margin: 0, fontSize: 20 }}>入口座位圖與姓名索引</h1>
        <p className="muted" style={{ margin: 0 }}>共 {data.people.length} 人。列印時紙張選 A4；要貼大張的，在列印視窗放大到 A3。</p>
        <label className="check"><input type="checkbox" checked={dept} onChange={(e) => setDept(e.target.checked)} />名單印出部門（同名的人才分得出來）</label>
        <div className="row"><button className="primary" onClick={() => window.print()}>列印</button></div>
      </header>
      {data.map ? (
        <section className="seat-print-map" data-testid="print-map">
          <h2>{data.eventName}</h2>
          <View map={data.map} image={data.image} label="會場座位圖" />
        </section>
      ) : <p className="muted seat-print-bar">還沒有儲存座位圖。</p>}
      {data.people.length > 0 && (
        <section className="seat-print-list">
          <h2>找姓名，看桌次</h2>
          <ul data-testid="print-names">
            {data.people.map((p, i) => (
              <li key={i}>
                <span><strong>{p.name}</strong>{dept && p.department && <small>{p.department}</small>}</span>
                <b>{p.table ?? '請洽報到台'}{p.table && p.seat && <small>座位 {p.seat}</small>}</b>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
