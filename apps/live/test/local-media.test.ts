import { describe, expect, it } from 'vitest';
import { mediaRefusal } from '../src/local-media';

describe('存在這台電腦的檔案', () => {
  it('出場影片：不是影片、太大的當場說怎麼辦', () => {
    const mb = 1024 * 1024;
    expect(mediaRefusal('clip', { type: 'video/mp4', size: 500 * mb })).toBeNull();
    expect(mediaRefusal('clip', { type: 'video/mp4', size: 501 * mb })).toMatch(/501 MB.*上限是 500 MB.*剪短/);
    expect(mediaRefusal('clip', { type: 'image/png', size: 1 })).toContain('請選 MP4');
  });
  it('自己的音樂：不是音樂、超過 30 MB 的當場說怎麼辦', () => {
    const mb = 1024 * 1024;
    expect(mediaRefusal('song', { type: 'audio/mpeg', size: 30 * mb })).toBeNull();
    expect(mediaRefusal('song', { type: 'audio/wav', size: 31 * mb })).toMatch(/31 MB.*上限是 30 MB.*MP3/);
    expect(mediaRefusal('song', { type: 'video/mp4', size: 1 })).toContain('請選 MP3');
  });
});
