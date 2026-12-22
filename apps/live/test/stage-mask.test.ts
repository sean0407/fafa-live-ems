import { describe, expect, it } from 'vitest';
import type { DrawView, StageBoard } from '@fafa/protocol';
import { maskForStage } from '../src/stage-mask';

const prize = { id: 'p', name: '頭獎', kind: 'normal', left: 0 } as never;
const spinning = { phase: 'spinning', prize, count: 1, id: 'd', seq: 1, round: 1, sample: ['王小明', '李華'] } as DrawView;
const revealed = { phase: 'revealed', prize, count: 1, id: 'd', seq: 1, round: 1, winners: [{ id: 'w', n: '王小明', d: '業務部' }] } as unknown as DrawView;
const board = { rules: ['規則'], winners: [{ prize: '頭獎', list: [{ id: 'w', n: '王小明', d: '業務部' }] }] } as unknown as StageBoard;

describe('離線時控台給舞台視窗的內容（AC-DRW-12）', () => {
  it('選了遮名：轉動的名字、揭曉、總覽都先遮好，送出去的資料裡沒有全名；部門與規則照舊', () => {
    for (const draw of [spinning, revealed]) {
      const out = maskForStage({ draw, team: null, board }, true);
      expect(JSON.stringify(out)).not.toContain('王小明');
      expect(JSON.stringify(out)).toContain('王○明');
      expect(out.board!.winners[0]!.list[0]!.d).toBe('業務部');
      expect(out.board!.rules).toEqual(['規則']);
    }
    // 原本的那一份（控台自己用）沒有被改到
    expect(JSON.stringify([revealed, board])).toContain('王小明');
  });
  it('還讀不到設定：當作要遮；明確沒選遮名才給全名', () => {
    expect(JSON.stringify(maskForStage({ draw: revealed, board }, undefined))).not.toContain('王小明');
    expect(maskForStage({ draw: revealed, board }, false)).toEqual({ draw: revealed, board });
    expect(maskForStage({ draw: null, board: null }, true)).toEqual({ draw: null, board: null });
  });
});
