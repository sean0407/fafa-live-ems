import type { CSSProperties, ReactNode } from 'react';
import { onPhoto, photoStyle, showVars, themeMark } from '@fafa/core/theme';
import { claimWebFont } from '@fafa/core/theme-apply';
import type { Look } from '@fafa/core/color';
import { bgOf, titleSize } from '@fafa/core/color';
import { STAGE_TEXTS, type StageTexts } from '@fafa/core/stage-custom';
import { StageHall } from './StageHall';

/** 預覽要用到的那幾項外觀 */
export type BoxLook = Pick<Look, 'theme' | 'primary' | 'onPrimary' | 'custom' | 'logo' | 'bg' | 'bgSmall' | 'trial'> & { shade?: number; bgs?: Look['bgs']; font?: Look['font'] };

/** 主題算出來的顏色（寫在畫框或手機框上） */
export const lookStyle = (look: BoxLook) => ({ ...showVars(look.theme, look.primary), '--primary': look.primary, '--primary-text': look.onPrimary }) as CSSProperties;

/** 大螢幕預覽的畫框：後台與官網共用。裡面放真的舞台元件（StageDraw、StageQuiz、StageWelcome）。 */
export function StageBox({ look, eventName, tab, view, label, seated = 0.7, aside = false, fonts, className = '', bare = false, children }: {
  look: BoxLook; eventName: string; tab: string; view: 'draw' | 'quiz' | 'welcome' | 'intro' | 'standby'; label: string;
  /** 宴會廳坐了幾成 */ seated?: number; /** 左邊有 QR：桌子往右讓，和真的舞台一樣 */ aside?: boolean;
  /** 主辦自己排的畫面：沒有刊頭 */ bare?: boolean;
  /** system：不為了預覽多抓字型檔 */ fonts?: 'web' | 'system'; className?: string; children: ReactNode;
}) {
  // 空白主題每個畫面可以有自己的背景
  const own = { ...look, bg: bgOf(look, view) };
  return (
    <div className={`stage-frame ${className}`} role="img" aria-label={label} {...themeMark(look.theme)} data-font={look.font ?? undefined} data-fonts={fonts ?? (look.font || claimWebFont(look.theme) ? 'web' : 'system')} data-view={view} data-bg={onPhoto(own) ? '' : undefined}
      style={{ ...lookStyle(look), ...photoStyle(own) }}>
      {view === 'standby' ? children : (
        <div className="stage-sheet">
          {look.theme === 'roundtable' && <StageHall seated={seated} aside={aside} />}
          {!bare && <div className="stage-top">
            <div className="stage-top-left"><span className="stage-tab">{tab}</span><span className="stage-ev">{eventName}</span></div>
            {look.logo && <div className="stage-meta"><img className="logo-chip" src={look.logo} alt="" /></div>}
          </div>}
          {children}
        </div>
      )}
      {look.trial && <span className="stage-marks"><span className="trial-mark">試用</span></span>}
    </div>
  );
}

/** 待機畫面的那張紙：活動名稱與 logo。 */
export function StandbySheet({ name, logo, hall, testid, scene, texts = {} }: { name: string; /** 主辦自己改的標題 */ texts?: StageTexts; /** 立體場景的畫布（後台的大預覽） */ scene?: ReactNode; logo?: string | null; /** 圓桌主題的宴會廳 */ hall: boolean; testid?: string }) {
  return (
    <span className="stage-sheet">
      {scene}
      {hall && <StageHall seated={0.7} />}
      <span className="stage-top"><span className="stage-top-left" /></span>
      <span className="stage-panel standby" data-testid={testid}>
        <span className="stage-card" data-band="預告">
          <span className="card-stub" data-backdrop="--stub-bg">
            {logo && <img className="logo-chip" src={logo} alt="" />}
            <span className="stage-sub">{texts.sub ?? STAGE_TEXTS.sub.was}</span>
          </span>
          <span className="card-body"><span className="stage-title" data-size={titleSize(texts.title ?? name)}>{texts.title ?? name}</span></span>
        </span>
      </span>
    </span>
  );
}
