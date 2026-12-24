import { Pile } from './box';
import { Paper } from './paper';
import { rolling, type Show, type StageSetup, type StageShow } from './show';

// 摸彩箱：一整疊摸彩券。報到一位就掉一張寫著名字的券進來；抽獎時整箱往上拋，拋到揭曉為止。
// 揭曉的那一張是網頁上的券（packages/ui 的樣式），翻到最前面。

const FONT = '"FaFa Serif", "Songti TC", "Noto Serif TC", "PMingLiU", serif';
/** 還沒有名字可以放時，券上寫吉祥話；存根一律寫「摸彩券」，不編號碼 */
const WORDS = ['大吉', '好運', '發大財', '旺旺', '福氣', '豐收', '如意', '滿載'];
const STUB = '摸彩券';
const COUNT = 46;
const TOSS_MS = 1500;

export async function start(setup: StageSetup): Promise<StageShow> {
  const { host } = setup;
  let show = setup.show;
  await document.fonts.load(`900 40px ${FONT}`, WORDS.join('') + STUB).catch(() => undefined);
  const words = (i: number) => ({ name: WORDS[i % WORDS.length]!, no: STUB });
  const pile = new Pile(host, setup, { count: COUNT, label: words, desk: null, name: FONT, no: FONT, width: (w) => w * 0.098, slow: () => setup.fail(true) });
  const paper = new Paper(setup.paper, setup);
  let phase = '';
  let tossing: ReturnType<typeof setInterval> | undefined;
  let turn = 0;
  let seen: readonly string[] = [];
  let written = '';

  const apply = () => {
    const d = show.view === 'draw' ? show.draw : null;
    const now = d ? `${d.id}:${d.phase}` : '';
    if (now !== phase) {
      const watched = d?.phase === 'revealed' && phase === `${d.id}:spinning`;
      phase = now;
      clearInterval(tossing); tossing = undefined;
      if (d?.phase !== 'revealed') paper.clear();
      if (d?.phase === 'spinning') {
        if (d.sample.length && written !== d.id) { written = d.id; pile.write((i) => ({ name: rolling(d.sample, i * 7) ?? WORDS[0]!, no: STUB })); }
        if (!setup.still) {
          pile.toss((turn += 1), 0.66);
          tossing = setInterval(() => { if (!document.hidden) pile.toss((turn += 1), 0.66); }, TOSS_MS);
        }
      }
      if (watched && d.live > 0) paper.pop(d.id.length + d.live * 17);
    }
    if (show.view === 'welcome') {
      // 剛報到的人：名字寫在券上掉進來。第一次看到的那一批不演
      if (seen.length) for (const name of [...show.recent].reverse()) if (!seen.includes(name)) pile.add(name, STUB);
      seen = show.recent;
    }
  };
  const go = () => pile.tick.run(show.view !== 'rest');
  apply(); go(); pile.tick.wake();
  return {
    set(next) {
      const old = show; show = next;
      if (show.view === 'rest') { clearInterval(tossing); tossing = undefined; phase = ''; paper.clear(); } else if (old !== next) apply();
      go(); pile.tick.wake(3000);
    },
    size() { paper.size(); },
    stop() { clearInterval(tossing); paper.dispose(); pile.dispose(); },
  };
}
