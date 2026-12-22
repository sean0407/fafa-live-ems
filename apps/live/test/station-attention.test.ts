import { describe, expect, it } from 'vitest';
import { offlineAttention } from '../src/station-offline';

// 審查回歸（T02d）：離線備援收起來時，操作者一定要看到的事會讓面板自動打開一次，狀態鈕也會標「!」。
// 只看「要不要提醒」：上傳問題、錯誤、名單過期、瀏覽器不保證保存；內容變了才再打開一次。

const base = { problems: [] as never[], error: '', local: null as never, usable: false, kept: null as boolean | null };
const local = {} as never;

describe('offlineAttention', () => {
  it('沒事就是空字串（面板維持收起來）', () => {
    expect(offlineAttention(base)).toBe('');
    expect(offlineAttention({ ...base, local, usable: true, kept: true })).toBe('');
  });
  it('名單過期、瀏覽器不保證保存也要提醒（不是只有上傳問題與錯誤）', () => {
    expect(offlineAttention({ ...base, local, usable: false, kept: true })).toBe('expired');
    expect(offlineAttention({ ...base, local, usable: true, kept: false })).toBe('not-kept');
  });
  it('問題變多、錯誤換了：內容不同，會再打開一次；一樣的就不會一直打開', () => {
    const one = offlineAttention({ ...base, local, usable: true, kept: true, problems: [{}] as never[] });
    const two = offlineAttention({ ...base, local, usable: true, kept: true, problems: [{}, {}] as never[] });
    const err = offlineAttention({ ...base, local, usable: true, kept: true, error: '上傳失敗' });
    expect(one).not.toBe('');
    expect(two).not.toBe(one);
    expect(err).toContain('error');
    expect(offlineAttention({ ...base, local, usable: true, kept: true, problems: [{}] as never[] })).toBe(one);
  });
});
