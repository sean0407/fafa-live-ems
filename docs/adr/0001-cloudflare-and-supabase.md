---
status: accepted（2026-12-14；技術決定依業界常規採用）
---

# 主機用 Cloudflare Workers 加 Supabase，不用 Next.js 與 Vercel

沒有採用常見的 Next.js＋Vercel 組合，原因有三個：單場要 3,000 條同時的 WebSocket 連線；控台與舞台要能完全離線；開發期只能用免費額度（D9），而 Vercel 免費方案不能商用。所以即時連線用 Cloudflare Durable Objects，前端做成靜態的 PWA，與 API 放在同一個 Worker；資料庫、主辦登入、圖片仍用 Supabase。

## Considered Options

- **Supabase Realtime**：連線數與訊息量有額度並按量加價，而且「伺服器說了算」的活動狀態機仍要另外找地方執行。
- **Ably、Pusher**：3,000 條連線的月費高出一個量級。
- **Next.js 部署到 Cloudflare**：多一層相容風險；可離線的畫面本來就不需要伺服器渲染。

## Consequences

- 執行環境不是 Node：選套件前先確認能在 Workers 上跑。
- 吃運算的工作（解析匯入檔、產生匯出檔、座位卡）放在瀏覽器做，或切成小批。
- 房間物件在執行中被換成新版時，進行中的連線會被切斷，所以活動進行中不能部署（AC-OPS-03）。
- Worker 連 Postgres 經過 Hyperdrive。官方文件要求接 Supabase 的直連位址；免費專案能不能這樣連在 T01 實測（U14）。連不上時的備援依序是：改接 Supabase 連線池的 session 模式位址、改走 Supabase 的 HTTP 介面呼叫資料庫函式。實測結果補在下面。

## 實測紀錄

- **連線方式（U14）**：測試環境的 Hyperdrive 接 Supabase 連線池的 session 模式位址，T01 起實際可用；沒有改用直連位址（免費專案的直連位址只有 IPv6）。
- **連線池上限**：session 模式每個使用者最多 15 條連線。Hyperdrive 對資料庫的連線上限要設在 12 以下（目前 10），超過時查詢排隊而不是失敗；`scripts/deploy-staging.mjs` 每次部署前檢查。
- **路由**：從台灣這條網路連 `workers.dev` 被送到洛杉磯機房（約 133 ms 來回），廣播延遲因此超過 300 ms 目標。正式網域與方案要再實測（待決定表 U10）。
