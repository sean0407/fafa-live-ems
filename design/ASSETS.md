# 素材登記

圖片、字型、音效只用自製或可商用授權的。新增素材時在這裡登記來源與授權。

## 字型（2026-12-21）

放在 `apps/api/public/fonts/`，網址 `/fonts/<檔名>`。只給舞台、控台、報到站與後台用；參加者手機頁不載入（體積預算 150 KB），一律用系統字型。

| 檔案 | 原始字型 | 粗細 | 收錄的字 | 大小 | 授權 | 來源 |
|---|---|---|---|---|---|---|
| `fafa-serif-900.woff2` | Noto Serif TC | 900 | Big5 常用字 5,401 字、英數、標點、全形符號 | 1.15 MB | SIL OFL 1.1（`OFL-NotoTC.txt`） | github.com/google/fonts `ofl/notoseriftc` |
| `fafa-sans-900.woff2` | Noto Sans TC | 900 | 同上 | 0.87 MB | SIL OFL 1.1（`OFL-NotoTC.txt`） | github.com/google/fonts `ofl/notosanstc` |
| `fafa-site-900-2.woff2` | Noto Sans TC（由 `fafa-sans-900.woff2` 再裁） | 900 | 只有官網標題用到的字（`apps/api/src/site/font-chars.ts`）與英數標點 | 56 KB | SIL OFL 1.1（`OFL-NotoTC.txt`） | 同上，`pyftsubset` 裁出 |
| `fafa-condensed-600.woff2` | Oswald | 600 | 英數與常用標點 | 8 KB | SIL OFL 1.1（`OFL-Oswald.txt`） | github.com/google/fonts `ofl/oswald` |
| `fafa-slab-800.woff2` | Roboto Slab | 800 | 英數與常用標點 | 14 KB | Apache 2.0（`LICENSE-RobotoSlab-Apache-2.0.txt`） | github.com/google/fonts `apache/robotoslab` |

- 做法：可變字型取單一粗細，再用 fonttools 只留上面的字，存成 woff2。字表以外的字（少見的姓名用字）由系統字型補上，字形會略不同但不會缺字。
- 檔名改過（OFL 規定改動後的字型不能沿用保留名稱），授權檔與字型放在一起。

## 音效（2026-12-21，T11）

沒有音檔。舞台的聲音由程式當場合成（瀏覽器內建的 Web Audio，`apps/live/src/sound.ts` 的 `SOUND_NOTES`），自製、沒有授權問題，離線時也播得出來，不佔下載量。

| 聲音 | 什麼時候 | 做法 |
|---|---|---|
| 喀 | 抽獎滾動中，每 0.12 秒 | 1400 Hz 方波 0.03 秒 |
| 揭曉 | 抽獎揭曉 | 上行琶音 C5–E5–G5，收在 C6／E6 長音 |
| 倒數 | 問答預備倒數、作答最後 5 秒，每秒一聲 | 880 Hz 0.12 秒 |
| 開始 | 開始作答 | 1320 Hz 0.28 秒 |
| 時間到 | 作答時間結束 | 330 → 247 Hz 低音 |
| 公布答案 | 個人與舞台模式公布答案 | 784 → 1175 Hz |
