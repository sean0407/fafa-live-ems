import { Pile } from './box';
import { Paper } from './paper';
import { newcomers, rolling, ticketNames, type Show, type StageSetup, type StageShow } from './show';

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
  const face = show.font ?? FONT;
  await document.fonts.load(`900 40px ${face}`, WORDS.join('') + STUB).catch(() => undefined);
  if (setup.gone()) throw new Error('gone');
  const words = (i: number) => ({ name: WORDS[i % WORDS.length]!, no: STUB });
  const build = () => new Pile(host, setup, { count: COUNT, label: words, desk: null, name: face, no: face, width: (w) => w * 0.098, slow: () => setup.fail(true) });
  let pile = build(), wide = host.clientWidth;
  const paper = new Paper(setup.paper, setup);
  let phase = '';
  let tossing: ReturnType<typeof setInterval> | undefined;
  let turn = 0;
  let seen: readonly string[] | null = null;

  const print = () => {
    const now = ticketNames(show);
    // 轉動時每張都印名字，平均分給每一位；其他時候只收掉不能再出現的
    if (show.view === 'draw' && now.length) pile.write((i) => ({ name: rolling(now, i)!, no: STUB }));
    else pile.write((i, was) => (WORDS.includes(was) || now.includes(was) ? { name: was, no: STUB } : words(i)));
  };
  const apply = () => {
    print();
    const d = show.view === 'draw' ? show.draw : null;
    const guest = show.view === 'intro' ? show.intro : null;
    const now = d ? `${d.id}:${d.phase}` : guest ? `intro:${guest.id}:${guest.kind}` : '';
    if (now !== phase) {
      const watched = d?.phase === 'revealed' && phase === `${d.id}:spinning`;
      phase = now;
      clearInterval(tossing); tossing = undefined;
      if (d?.phase !== 'revealed') paper.clear();
      if (d?.phase === 'spinning') {
        if (!setup.still) {
          pile.toss((turn += 1), 0.66);
          tossing = setInterval(() => { if (!document.hidden && !setup.away) pile.toss((turn += 1), 0.66); }, TOSS_MS);
        }
      }
      // 換一位出場：整箱的券往上拋，表演拋得最高
      if (guest && !setup.still) pile.toss((turn += 1), guest.kind === 'show' ? 1 : guest.kind === 'guest' ? 0.7 : 0.45);
      if (watched && d.live > 0) paper.pop(d.id.length + d.live * 17);
    }
    if (show.view === 'welcome') {
      // 剛報到的人：名字寫在券上掉進來
      for (const name of newcomers(show.recent, seen)) pile.add(name, STUB);
      seen = show.recent;
    }
  };
  const go = () => pile.tick.run(show.view !== 'rest');
  apply(); go(); pile.tick.wake();
  return {
    set(next) {
      const old = show; show = next;
      if (show.view === 'rest') { clearInterval(tossing); tossing = undefined; phase = ''; paper.clear(); print(); } else if (old !== next) apply();
      go(); pile.tick.wake(3000);
    },
    size() {
      paper.size();
      // 券的大小跟著畫面寬度：先開視窗再按全螢幕時，照新的大小重新倒一箱
      if (Math.abs(host.clientWidth / wide - 1) < 0.05) return;
      wide = host.clientWidth; pile.dispose(); pile = build(); print(); go(); pile.tick.wake(4000);
    },
    stop() { clearInterval(tossing); paper.dispose(); pile.dispose(); },
  };
}
