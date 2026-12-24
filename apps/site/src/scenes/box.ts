import { DEMO_ROSTER } from '@fafa/core/demo';
import { Pile } from '@fafa/scenes/box';
import type { Scene, Setup, Spot } from './scene';

// B 摸彩箱：一疊真的會掉、會撞、撥得動的摸彩券。抽獎時整箱往上拋，落下前抓住一張。
// 結尾那一段正好掉 20 張：試用就是 20 個人。

const label = (i: number) => ({ name: DEMO_ROSTER[(i * 7) % DEMO_ROSTER.length]!.name, no: String(1001 + ((i * 37) % 900)) });

export async function start(setup: Setup): Promise<Scene> {
  await Promise.all([document.fonts.load('900 40px "FaFa Site Serif"', DEMO_ROSTER.map((p) => p.name).join('')), document.fonts.load('600 20px "FaFa Num"', '0123')]);
  const [hero, end] = ['hero', 'end'].map((k) => setup.spots.find((s) => s.dataset.scene === k)!);
  const box = new Pile(hero!, setup, { count: setup.phone ? 18 : 28, label, phone: setup.phone, desk: hero!.querySelector<HTMLElement>('.pitch') });
  let trial: Pile | null = null;
  let spot: Spot = 'hero', on = false, turn = 0;
  const go = () => {
    box.tick.run(on && spot === 'hero');
    if (spot === 'end' && on) trial ??= new Pile(end!, setup, { count: 20, label, phone: setup.phone, desk: null });
    trial?.tick.run(on && spot === 'end');
  };
  box.tick.wake();
  setup.ready();
  return {
    at(s) { spot = s; go(); trial?.tick.wake(); },
    run(v) { on = v; go(); },
    spin() { box.toss((turn += 1)); },
    won(name) { box.catch(name); },
    people() { /* 這個場景不看人數 */ },
    cut() { /* 底色由 CSS 換 */ },
  };
}
