import { describe, expect, it } from 'vitest';
import { lengthLabel, RESCUE_KEEP_MS, RESCUE_MAX_BYTES, rescueRefusal, rescueStale, sizeLabel } from '../src/rescue-store';

describe('救場影片', () => {
  it('選檔當下就擋：不是影片、超過 500 MB，都說怎麼辦', () => {
    expect(rescueRefusal({ type: 'video/mp4', size: RESCUE_MAX_BYTES })).toBeNull();
    expect(rescueRefusal({ type: 'application/pdf', size: 10 })).toContain('請選 MP4');
    expect(rescueRefusal({ type: '', size: 10 })).toContain('請選 MP4');
    expect(rescueRefusal({ type: 'video/mp4', size: RESCUE_MAX_BYTES + 1024 * 1024 })).toBe('影片太大（501 MB），上限是 500 MB。請剪短，或轉成 1080p 再選。');
  });
  it('30 天沒開過那場活動才清', () => {
    const now = Date.UTC(2027, 0, 31);
    expect(rescueStale({ usedAt: now - RESCUE_KEEP_MS }, now)).toBe(false);
    expect(rescueStale({ usedAt: now - RESCUE_KEEP_MS - 1 }, now)).toBe(true);
  });
  it('大小與長度寫成人看得懂的', () => {
    expect([sizeLabel(300), sizeLabel(11_645), sizeLabel(48 * 1024 * 1024)]).toEqual(['1 KB', '11 KB', '48 MB']);
    expect([lengthLabel(2.04), lengthLabel(65), lengthLabel(600)]).toEqual(['0:02', '1:05', '10:00']);
  });
});
