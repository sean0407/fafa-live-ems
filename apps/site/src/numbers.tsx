import { useEffect, useState } from 'react';
import { ADDONS, DISCOUNT_LABELS, isListed, LISTED_MAX, ntd, PRICES_TENTATIVE, quote, tierFor, TIERS, type AddonKey } from '@fafa/core/pricing';
import { keepDates } from '@fafa/core/keep';
import { cue } from './cues';

const STEPS = 10;
/** 拉桿的位置換成人數：每個級距一樣寬，小場次才拉得準。 */
const peopleAt = (pos: number) => {
  const t = TIERS[Math.min(TIERS.length - 1, Math.floor((pos - 1) / STEPS))]!;
  const k = ((pos - 1) % STEPS) + 1;
  return Math.max(1, Math.round((t.min - 1 + ((t.max - t.min + 1) * k) / STEPS) / 10) * 10);
};
const posOf = (people: number) => {
  let best = 1;
  for (let p = 1; p <= TIERS.length * STEPS; p += 1) if (peopleAt(p) <= people) best = p;
  return best;
};

/** 價格：金額和下單頁用同一支算式（core 的 quote）。 */
export function Price() {
  const [people, setPeople] = useState(300);
  const [typed, setTyped] = useState<string | null>(null);
  const [addons, setAddons] = useState<AddonKey[]>([]);
  const tier = tierFor(people);
  const q = tier && isListed(tier) && quote({ tier: tier.key, addons, orgDiscount: 'none', at: Date.now() });
  const total = q ? ntd(q.total) : '';
  useEffect(() => { cue({ people, total }); }, [people, total]);
  const open = (document.querySelector<HTMLElement>('[data-play="price"]')?.dataset.open ?? '').split(' ').includes(tier?.key ?? '-');
  const type = (v: string) => { setTyped(v); const n = Math.floor(Number(v)); if (n >= 1) setPeople(Math.min(99_999, n)); };
  return (
    <div className="price-box">
      <div className="price-in">
        <label className="people"><span>名單人數</span><span className="people-n"><input inputMode="numeric" value={typed ?? String(people)} onChange={(e) => type(e.target.value.replace(/\D/g, '').slice(0, 5))} onBlur={() => setTyped(null)} data-testid="price-people" /> 人</span></label>
        <input type="range" min={1} max={TIERS.length * STEPS} value={posOf(people)} onChange={(e) => { setTyped(null); setPeople(peopleAt(Number(e.target.value))); }} aria-label="拉動改人數" aria-valuetext={`${people} 人`} data-testid="price-range" />
        {q && <fieldset><legend>加購人手{PRICES_TENTATIVE && '（暫定）'}</legend>
          {ADDONS.map((a) => (
            <label key={a.key} className="addon"><input type="checkbox" checked={addons.includes(a.key)} onChange={(e) => setAddons(e.target.checked ? [...addons, a.key] : addons.filter((x) => x !== a.key))} /><span>{a.label}</span><b>{ntd(a.price)}</b></label>
          ))}
        </fieldset>}
      </div>
      <div className="price-out" aria-live="polite" data-testid="price-out">
        {q ? (
          <>
            <p className="total">{ntd(q.total)}</p>
            <p>{PRICES_TENTATIVE && <><strong>暫定價格</strong>，</>}每場含稅，功能全包。</p>
            <dl>
              <div><dt>{tier.label}</dt><dd>{ntd(q.base)}</dd></div>
              {q.discount && <div><dt>{DISCOUNT_LABELS[q.discount]}</dt><dd>−{ntd(q.base - q.sessionFee)}</dd></div>}
              {q.addonTotal > 0 && <div><dt>加購</dt><dd>{ntd(q.addonTotal)}</dd></div>}
            </dl>
            <p>{open ? '可以線上下單。' : <>這個人數目前要<a href={`/contact?people=${people}`}>先洽詢</a>。</>}</p>
            <a className="btn" href="/app/">免費試用</a>
          </>
        ) : (
          <>
            <p className="total ask"><span>超過 {LISTED_MAX} 人，</span><span>客製洽談</span></p>
            <a className="btn" href={`/contact?people=${people}`}>留下聯絡方式</a>
          </>
        )}
      </div>
    </div>
  );
}

const day = (d: string) => new Intl.DateTimeFormat('zh-TW', { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
/** 預設的活動日：一個月後 */
const soon = () => new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

/** 選活動日期，看每一種資料留到哪一天。 */
export function Keep() {
  const [date, setDate] = useState(soon);
  const [last, setLast] = useState(() => keepDates(soon())!);
  const change = (v: string) => { setDate(v); const next = keepDates(v); if (next) setLast(next); };
  return (
    <>
      <label className="when">活動日期 <input type="date" value={date} onChange={(e) => change(e.target.value)} data-testid="keep-date" /></label>
      <ol className="keep" data-testid="keep" aria-live="polite">
        <li><time dateTime={last.event}>{day(last.event)}</time><b>活動當天</b></li>
        <li><time dateTime={last.usable}>{day(last.usable)}</time><b>最後一天能操作</b><span>之後只能查看與匯出</span></li>
        <li><time dateTime={last.roster}>{day(last.roster)}</time><b>名單、報到、作答留到這天</b><span>隔天自動刪除</span></li>
        <li><time dateTime={last.winners}>{day(last.winners)}</time><b>中獎清冊留到這天</b><span>方便報稅，隔天自動刪除</span></li>
      </ol>
    </>
  );
}
