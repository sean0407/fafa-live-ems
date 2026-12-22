import qrcode from 'qrcode-generator';

/** QR 四周要留的空白（模組數）。少於 4 格有些手機掃不到。 */
export const QR_QUIET = 4;

/**
 * 把文字變成 QR 的向量路徑：size 是每邊的模組數，path 是黑色模組（每一列連續的黑格合成一段）。
 * 用 SVG 畫，列印時不會糊；一頁 300 個也只是 300 個節點。
 */
export function qrPath(text: string, opts: { dense?: boolean } = {}): { size: number; path: string } {
  // dense：內容只有大寫英數與 $*-.: 的長資料（同步碼）用英數模式、最低容錯，同樣的內容格子最少
  const qr = qrcode(0, opts.dense ? 'L' : 'M');
  if (opts.dense) qr.addData(text, 'Alphanumeric'); else qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = '';
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!qr.isDark(r, c)) { c += 1; continue; }
      let end = c;
      while (end < size && qr.isDark(r, end)) end += 1;
      path += `M${c} ${r}h${end - c}v1h-${end - c}z`;
      c = end;
    }
  }
  return { size, path };
}
