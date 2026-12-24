# 發發互動 FaFa Live

尾牙、春酒等企業活動用的報到＋抽獎＋現場問答網頁系統。參加者掃 QR 就能用，不必裝 App、不必加 LINE 官方帳號；單場 3,000 人；現場網路不好時可以切到離線模式辦完整場。

## 目前狀態

開發中，還沒有正式版。收款帳戶、價格頁等內容是範例，不能拿來收款。

## 文件

| 想知道 | 看哪裡 |
|---|---|
| 用語 | `GLOSSARY.md` |
| 重大技術決定 | `docs/adr/` |
| 現場操作與出狀況時 | `docs/runbook/` |
| 視覺規格與素材授權 | `design/` |

程式註解裡的 `AC-`、`T`、`U`、`P` 編號對應維護者內部的規格與待決定表，不影響閱讀程式。

## 開發

需要：Node 22 以上、npm、Docker、Supabase CLI、Google Chrome（測試用，不另外下載瀏覽器）、age（還原演練用的加密工具）。正式環境的工具要 Node 22.18 以上。

```bash
npm install
npm run db:start      # 本機 Supabase（資料庫、登入、假信箱），連接埠 556xx
npm run dev           # 建置前端並啟動，打開 http://localhost:8787/app/
```

| 指令 | 做什麼 |
|---|---|
| `npm test` | 單元測試＋320 與 375 寬度的版面檢查 |
| `npm run test:e2e` | 流程測試（會自己啟動本機伺服器） |
| `npm run typecheck` | 型別檢查 |
| `npm run db:reset` | 清空本機資料庫並重跑全部 migration |
| `npm run seed:demo -- --owner <登入的 Email>` | 建立一場示範活動（假名單、3 個獎項） |
| `npm run seed:rehearsal -- --owner <登入的 Email> --date <彩排日期>` | 建立實機彩排用的兩場假活動，並存一份驗證碼 CSV 到 `rehearsal-out/`（不進版控） |
| `npm run check:env -- --target staging` | 檢查測試或正式環境的設定（只讀） |
| `npm run db:backup`、`db:verify`、`db:deletions` | 備份、確認備份解得開、匯出刪除清單 |
| `npm run db:restore`、`db:restore-confirm` | 還原到空的資料庫、處理完之後解除「等人確認」 |

正式環境的建立、部署、撤回、備份與還原見 `docs/runbook/production.md`。

本機登入的驗證信在假信箱：`supabase status` 列出的 Mailpit 網址。

## 授權

本專案採 Business Source License 1.1（`LICENSE`），原始碼公開，但在轉換日之前不是 OSI 定義的開放原始碼授權。每個版本公開滿 4 年後改為 Apache License 2.0。

- 可以：閱讀、修改、散布、在非正式環境測試。
- 要付費取得授權：正式使用，包括拿來辦自己公司的活動。請開 issue 聯絡。

`apps/api/public/fonts/` 的字型是第三方素材，各自依資料夾內的授權（SIL OFL 1.1、Apache 2.0），來源見 `design/ASSETS.md`。打包進網頁的第三方程式，授權聲明在建置時產生，和網頁放在一起（例如 `/play/license.md`）。
