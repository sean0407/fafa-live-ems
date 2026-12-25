import { describe, expect, it } from 'vitest';
import { mediaRefusal } from '../src/local-media';

describe('存在這台電腦的檔案', () => {
  it('出場影片：不是影片、太大的當場說怎麼辦', () => {
    const mb = 1024 * 1024;
    expect(mediaRefusal('clip', { type: 'video/mp4', size: 500 * mb })).toBeNull();
    expect(mediaRefusal('clip', { type: 'video/mp4', size: 501 * mb })).toMatch(/501 MB.*上限是 500 MB.*剪短/);
    expect(mediaRefusal('clip', { type: 'image/png', size: 1 })).toContain('請選 MP4');
  });
});
