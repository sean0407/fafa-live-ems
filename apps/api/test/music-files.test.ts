import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CUES, MUSIC_SPOTS, RECOMMENDED, SFX, trackOf, TRACKS } from '@fafa/core';

describe('內建的檔案（AC-BGM-01、06）', () => {
  const dir = new URL('../public/music/', import.meta.url);
  const files = [...[...TRACKS, ...SFX].map((t) => t.file), ...Object.values(CUES)];
  it('每個檔案都在、內容和檔名的指紋一致、沒有多的；一首 2 MB、全部 24 MB 以內', () => {
    expect(readdirSync(dir).filter((f) => f.endsWith('.m4a')).sort()).toEqual([...files].sort());
    let total = 0;
    for (const f of files) {
      const b = readFileSync(new URL(f, dir));
      total += b.length;
      expect(b.length, f).toBeLessThan(2_000_000);
      expect(f, f).toContain(createHash('sha256').update(b).digest('hex').slice(0, 8));
    }
    expect(total).toBeLessThan(24_000_000);
  });
  it('每一個都登記在素材清單；推薦的都存在、每種場景 3 首不重複', () => {
    const assets = readFileSync(new URL('../../../design/ASSETS.md', import.meta.url), 'utf8');
    for (const f of files) expect(assets, f).toContain(f);
    for (const k of MUSIC_SPOTS) {
      expect(new Set(RECOMMENDED[k]).size, k).toBe(3);
      for (const t of RECOMMENDED[k]) expect(trackOf(t), t).not.toBeNull();
    }
    expect(SFX).toHaveLength(8);
  });
});
