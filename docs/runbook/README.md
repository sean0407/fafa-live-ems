# 維運手冊索引

對象：所有人。先看下表，找到自己的角色與時間點。

| 文件 | 對象 | 什麼時候看 |
|---|---|---|
| [quick-start.md](quick-start.md) | 主辦方 | 第一次使用，一頁看完 |
| [before-event.md](before-event.md) | 主辦方、平台管理員、現場工作人員 | 活動前 2 週到前 1 天 |
| [event-night.md](event-night.md) | 現場工作人員、主辦方 | 活動當晚 |
| [offline.md](offline.md) | 現場工作人員、主辦方 | 網路斷了，或事先練習 |
| [incident.md](incident.md) | 現場工作人員、平台管理員 | 出狀況時 |
| [data-deletion.md](data-deletion.md) | 主辦方、平台管理員、現場工作人員 | 活動後 |
| [production.md](production.md) | 平台管理員 | 建立正式環境、每次上線、撤回、備份、還原 |

## 閱讀順序

1. 主辦方：quick-start → before-event → event-night → data-deletion。
2. 現場工作人員：event-night → offline → incident → data-deletion 的「清除報到站資料」。
3. 平台管理員：incident 的第六到八節 → data-deletion → production。

## 寫法約定

- 按鈕、標題、提示文字都抄自畫面，用「」框起來。畫面改了，要同步改這裡；`apps/api/test/runbook.test.ts` 會逐句對，對不上就不通過。
- 時間一律是台北時間。
- 範例姓名都是假名。文件不放真實姓名、Email、金鑰、帶編號的網址與金額。
- 「（待確認：……）」代表還沒查證的地方，不要當成已定案的做法。
