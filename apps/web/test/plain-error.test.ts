import { expect, it } from 'vitest';
import { plain } from '../src/hooks';

it('用到才下載的程式沒拿到：說中文、說怎麼做；其他錯誤照原本的', () => {
  for (const m of ['Failed to fetch dynamically imported module: https://x/app/assets/xlsx-1.js', 'error loading dynamically imported module', 'Importing a module script failed.']) expect(plain(new Error(m))).toBe('這個功能沒有載入成功。請重新整理這一頁再試一次。');
  expect(plain(new Error('名單是空的。'))).toBe('名單是空的。');
});
