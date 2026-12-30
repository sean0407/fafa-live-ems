import { titleSize } from '@fafa/core/color';
import type { StageIntro as Intro } from '@fafa/protocol';
import type { ViewLayout } from '@fafa/core/stage-layout';
import { StageFree, type FreeEdit } from './StageFree';

/** 沒填職稱時，名稱上面那一行寫什麼。 */
export const INTRO_LABELS: Record<Intro['kind'], string> = { host: '主持人', show: '表演', guest: '貴賓' };

const n = (s: string) => [...s].length;
/** 字很多：照片縮小、字也縮小 */
export const denseIntro = (i: Pick<Intro, 'name' | 'title' | 'line'>): boolean => n(i.name) > 24 || n(i.title) > 18 || n(i.line) > 30;

/**
 * 出場頁（AC-ENT）：照片、職稱、名稱、一句介紹。照片照原本的比例放，不裁切；沒有照片時文字放大置中，不留空位。
 * photo 由呼叫的人決定（還沒載好、載不到就給 null）。
 */
export function StageIntro({ intro, photo, place, logo, edit, onBoxes }: {
  intro: Omit<Intro, 'id' | 'photo'>; photo: string | null;
  /** 主辦自己排的位置，每一位共用；logo 只有自己排時由這裡放（平常在刊頭） */ place?: ViewLayout | undefined; logo?: string | null;
} & FreeEdit) {
  const dense = denseIntro(intro);
  const face = photo && <div className="intro-photo"><img src={photo} alt="" decoding="sync" data-testid="intro-photo" /></div>;
  const words = (
    <div className="intro-text">
      <p className="intro-role" data-testid="intro-role" data-long={n(intro.title) > 18 ? '' : undefined}>{intro.title || INTRO_LABELS[intro.kind]}</p>
      <p className="stage-title" data-testid="intro-name" data-size={titleSize(intro.name)}>{intro.name}</p>
      {intro.line && <p className="intro-line" data-testid="intro-line" data-long={n(intro.line) > 30 ? '' : undefined}>{intro.line}</p>}
    </div>
  );
  if (place) return (
    <StageFree view="intro" place={place} edit={edit} onBoxes={onBoxes} attrs={{ 'data-kind': intro.kind, 'data-photo': photo ? '' : undefined, 'data-dense': dense ? '' : undefined }}
      items={{ photo: face, text: words, logo: logo && <img className="logo-chip" src={logo} alt="" data-testid="stage-logo" /> }} />
  );
  return (
    <div className="stage-panel intro" data-testid="stage-intro" data-kind={intro.kind} data-photo={photo ? '' : undefined} data-dense={dense ? '' : undefined}>
      <div className="stage-card" data-band="出場" data-stub="none">
        <div className="card-body intro-body">
          {face}
          {words}
        </div>
      </div>
    </div>
  );
}
