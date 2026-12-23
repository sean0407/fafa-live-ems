import type { CSSProperties, ReactNode } from 'react';
import { blendsIn, isLongOption, optionLook } from '@fafa/core/quiz-look';
import { showVars } from '@fafa/core/theme';
import { lookStyle, type BoxLook } from './StageBox';

// 參加者手機的預覽：後台與官網共用，樣式和參加者手機頁同一份（phone.css）。

/** 手機框。label 有給：整個當成一張圖給報讀軟體（裡面不能操作）；沒給：裡面的按鈕是真的。 */
export function PhoneBox({ look, label, testid, className = '', data, children }: { look: BoxLook; label?: string; testid?: string; className?: string; data?: Record<string, string>; children: ReactNode }) {
  return (
    <div className={`look-phone att ${className}`} {...(label ? { role: 'img', 'aria-label': label } : {})} data-testid={testid} {...data} data-theme={look.theme} data-fonts="system"
      style={{ ...lookStyle(look), ...(look.bgSmall ? { backgroundImage: `url("${look.bgSmall}")` } : {}) }}>{children}</div>
  );
}

/** 最上面一條：logo 與活動名稱 */
export const PhoneBand = ({ look, name }: { look: BoxLook; name: string }) => <div className="look-band">{look.logo && <img className="logo-chip" src={look.logo} alt="" />}<p>{name}</p></div>;

/** 報到卡：狀態、姓名、桌次。status 沒給就是「已報到」。 */
export function PhonePass({ name, table, status, scene, children }: { name: string; table: string; status?: ReactNode; scene?: string; children?: ReactNode }) {
  return (
    <div className="pass" data-checked={status ? undefined : 'true'}>
      <div className="pass-a">
        <div className="pass-status">{status ?? <p className="checked"><span aria-hidden="true">✓ </span>已報到</p>}</div>
        <p className="pass-name">{name}，你好</p>
      </div>
      <div className="pass-b"><p className="pass-label">桌次</p><p className="big pass-table" style={{ '--u': '1.2' } as CSSProperties}>{table}</p></div>
      {scene && <p className="pass-scene" style={{ margin: 0 }}>{scene}</p>}
      {children}
    </div>
  );
}

/** 作答的那一頁：題號、秒數、答案鈕。onPick 有給才按得下去。 */
export function PhonePad({ look, idx, total, limit, options, onPick }: { look: BoxLook; idx: number; total: number; limit: number; options: readonly string[]; onPick?: (i: number) => void }) {
  const ground = look.bg ? null : (showVars(look.theme, look.custom ? look.primary : null) as Record<string, string>)['--ground'];
  return (
    <div className="quiz-card" data-pad="">
      <p className="pad-top">
        <span className="pad-q"><span>第 <b>{idx + 1}</b>／{total} 題</span><small>題目在大螢幕上</small></span>
        <span className="pad-sec"><b>{limit}</b><i>秒</i></span>
      </p>
      <div className="pad-bar"><span style={{ width: '100%' }} /></div>
      <div className="quiz-buttons" data-n={options.length} data-edge={options.some((_, i) => blendsIn(optionLook(i, look.theme).bg, ground)) ? '' : undefined}>
        {options.map((o, i) => {
          const l = optionLook(i, look.theme);
          const props = { className: 'qopt quiz-button', 'data-long': isLongOption(o) ? '' : undefined, style: { '--opt-bg': l.bg, '--opt-fg': l.fg } as CSSProperties };
          const inside = <><span className="qopt-letter">{l.letter}</span><span className="qshape" data-shape={l.shape} aria-hidden="true" /><span className="qopt-text">{o}</span></>;
          return onPick
            ? <button key={i} type="button" {...props} aria-label={`選 ${l.letter}：${o}`} onClick={() => onPick(i)}>{inside}</button>
            : <span key={i} {...props}>{inside}</span>;
        })}
      </div>
    </div>
  );
}
