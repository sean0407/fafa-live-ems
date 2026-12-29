import { describe, expect, it } from 'vitest';
import { bare, defaultFlow, flowAdd, flowGo, flowMatch, flowNext, flowRest, flowRows, FLOW_START, toFlow, type FlowSource } from '../src/flow';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const S: FlowSource = {
  intros: [{ id: id(1), name: '王小明' }], prizes: [{ id: id(2), name: '三獎', quantity: 10 }, { id: id(3), name: '頭獎', quantity: 1 }],
  quizzes: [{ id: id(4), name: '小學堂', count: 4 }, { id: id(5), name: '空的', count: 0 }], images: [{ id: id(6), name: '用餐' }],
};
const rows = flowRows(null, S);

describe('節目流程（AC-CON-19）', () => {
  it('沒排過時照常見順序：報到、出場、抽獎、問答、得獎者總覽', () => {
    expect(rows.map((r) => r.name)).toEqual(['歡迎牆', '王小明', '三獎', '頭獎', '小學堂', '得獎者總覽']);
    expect(flowRest(rows, S).filter((r) => r.ref).map((r) => r.name)).toEqual(['空的', '用餐']);
  });
  it('按下一步照順序走完；跳過的不再出現；跳著播的回頭補', () => {
    let v = FLOW_START;
    const seen: string[] = [];
    for (let r = flowNext(rows, v); r; r = flowNext(rows, v)) { seen.push(r.name); v = flowGo(rows, v, r.id); }
    expect(seen).toEqual(rows.map((r) => r.name));
    v = flowGo(rows, FLOW_START, 'welcome');
    v = { ...v, skip: [`intro-${id(1)}`] };
    expect(flowNext(rows, v)!.name).toBe('三獎');
    v = flowGo(rows, v, `quiz-${id(4)}`);
    expect(flowNext(rows, v)!.name).toBe('得獎者總覽');
    v = flowGo(rows, v, 'winners');
    expect(flowNext(rows, v)!.name).toBe('三獎');
  });
  it('已經抽完的獎不會是下一步', () => {
    const out = flowRows(null, { ...S, prizes: [{ ...S.prizes[0]!, left: 0 }, { ...S.prizes[1]!, left: 1 }] });
    expect(flowNext(out, flowGo(out, FLOW_START, `intro-${id(1)}`))!.name).toBe('頭獎');
  });
  it('換了主控的電腦：從大螢幕上的那一項接著走，前面的當作播過了', () => {
    const at = flowMatch(rows, { k: 'prize', ref: id(3) }, null, FLOW_START)!;
    expect(flowNext(rows, flowGo(rows, FLOW_START, at))!.name).toBe('小學堂');
  });
  it('中場臨時按待機、得獎者總覽，不會跳到流程後面同樣的那一列', () => {
    const v = flowGo(rows, FLOW_START, 'welcome');
    expect(flowMatch(rows, { k: 'winners' }, `intro-${id(1)}`, v)).toBeNull();
    expect(flowMatch(rows, { k: 'winners' }, 'winners', v)).toBe('winners');
    expect(flowMatch(rows, { k: 'standby' }, null, FLOW_START)).toBeNull();
  });
  it('刪掉的項目自己略過；同一個畫面可以放第二次', () => {
    expect(flowRows(defaultFlow(S), { ...S, prizes: [] }).map((r) => r.k)).toEqual(['welcome', 'intro', 'quiz', 'winners']);
    const more = flowAdd(rows, { id: 'winners', k: 'winners' }, 'welcome');
    expect(more.map((r) => r.id).slice(0, 2)).toEqual(['welcome', 'winners-2']);
    expect(toFlow(more)).toEqual(more);
  });
  it('送來的不對就不收', () => {
    expect(toFlow(bare(rows))).toEqual(bare(rows));
    for (const bad of [null, {}, [{ id: 'a', k: 'prize' }], [{ id: 'a', k: 'welcome', ref: id(1) }], [{ id: 'a', k: 'hold' }], [{ id: 'a', k: 'rules' }, { id: 'a', k: 'rules' }], [{ id: '<b>', k: 'rules' }], Array.from({ length: 201 }, (_, i) => ({ id: `r${i}`, k: 'rules' }))]) expect(toFlow(bad)).toBeNull();
  });
});
