# 主題設計規格：控台、報到站、後台（T02d、T02e 照這份做）

> 後來多了第四個主題「圓桌」（`roundtable`），現在是活動與後台的預設。下面的表只列前三個；圓桌的顏色以 `packages/core/src/theme.ts` 為準，造型在 `apps/web/src/admin.css`、`packages/ui`。

T02a～c 已經做好的：活動的 `theme`（`newspaper` 號外、`broadcast` 轉播、`ticket` 摸彩券）、舞台、參加者手機頁、後台「主視覺」頁。
這份寫剩下兩片的設計。長相以 `design/directions-v2.html` 的「後台 名單」「控台 抽獎」樣板為準，這裡只補樣板沒講的。

## 0. 先知道的規則（T02a～c 定的，後面都要照）

- **顏色只有一個來源**：`packages/core/src/theme.ts` 的 `themeVars(theme, primary, mode)`。樣式表只用它算出來的 CSS 變數，不要另外寫死顏色。要新增一組「字／底」，同時加進 `themeTextPairs`，`packages/core/test/theme.test.ts` 會拿各種主色量對比 ≥ 4.5。
- **整頁套主題**：`applyTheme(document.documentElement, theme, primary, mode)`（`packages/core/src/theme-apply.ts`）。它寫 `data-theme`、`data-mode`（`tool` 或 `admin`）、`data-fonts="web"` 與全部變數。base.css 目前還沒有 `[data-mode]` 的規則，T02d 要加。
- **變數命名**：展示用（舞台、手機）`--ground --on-ground --mute-ground --card --on-card --mute-card --num --accent --line --card-line --brand --on-brand --brand-edge --card-edge`；工具用 `--bg --surface --text --muted --border --field --primary --primary-text --primary-edge --danger --danger-text --warn-text --side --on-side --side-now --on-side-now`。`--brand` 是主辦主色，`--primary` 是主要按鈕的顏色，兩個不一定相同（號外的主要按鈕是墨色）。
- **色塊跟底分不開就加邊線，不改顏色**：對比低於 1.5 時用 `--brand-edge`／`--card-edge`／`--primary-edge`（theme.ts 的 `edge()`），手機答案鈕用 `fit.ts` 的 `blendsIn()`。同一組按鈕裡有一顆要加，整組就一起加（只加一顆看起來像被選中）。
- **字型**：`--f-head`（大標）、`--f-num`（數字）兩個角色，其餘一律系統黑體 `--f-hei`。號外：`FaFa Serif`（1.15 MB）＋系統 Didot；轉播：`FaFa Sans`（0.87 MB）＋`FaFa Condensed`（8 KB）；摸彩券：舞台用 `FaFa Sans`（和轉播同一個檔），後台、控台、報到站的標題用系統粗黑體，數字 `FaFa Slab`（14 KB）。兩個中文大檔一頁只能出現一個：整頁主題用 `applyTheme`（會佔住），頁面裡別的主題的區塊用 `claimWebFont()`，拿不到就標 `data-fonts="system"`。參加者頁不載任何字型檔（`/fonts/` 不能出現在它的 bundle）。
- **舞台樣式只認畫框自己的主題**：`:where(.stage-frame)[data-theme="…"]`。後台換外觀後，「主視覺」頁的舞台預覽、手機預覽（`.look-phone.att`）、三張縮圖都要維持自己的 `data-theme` 與行內變數，不能被 `<html>` 的主題蓋掉（T02e 要加一條測試）。
- **字放不下時的順序**（舞台 `stage-fit.ts`、手機 `fit.ts`）：先照字數縮字級 → 折行 → 最後才用刪節號；姓名可以刪節，獎項、題目、選項不能。字寬估計：中文 1、大寫英文 0.75、其他英數 0.6。
- **固定淺色底的區塊字也固定用深色**（`.warn`、`.quiz-result` 這類），不跟主題的字色走。

## 1. 控台與報到站（T02d）

套用：控台 `applyTheme(root, look.theme, look.primary, 'tool')`，`look` 來自 `useEventLook(eventId)`；報到站用 `view.look`（離線時是離線包的 `off.local.pack.look`），並把 `Desk` 現在行內設的 `--primary`、`--primary-text` 拿掉。報到站登入與 PIN 畫面還不知道主題：用這台上次記下的（建議 `localStorage['fafa.station.look.<活動代碼>']` 存 `{theme, primary}`），沒有就摸彩券。

| 變數（tool） | 號外 | 轉播（暗） | 摸彩券 |
|---|---|---|---|
| `--bg`／`--surface` | `#f2ede1`／`#fbf9f4` | `#0d0f13`／`#191c23` | `#f3ecd9`／`#fbf8f0` |
| `--text`／`--muted` | `#17140f`／`#5b5448` | `#f4f5f7`／`#a0a7b4` | `#1b1a17`／`#5f584a` |
| `--border`／`--field` | `#17140f33`／`#17140f` | `#3a404d`／`#7a8294` | `#1b1a1733`／`#1b1a17` |
| `--primary`／`--primary-text` | 墨 `#17140f`／`#f2ede1` | 主色／自動 | 主色／自動 |
| `--danger`（按鈕底）／`--danger-text` | `#a3241c`／同 | `#b3261e`／`#ff9a8f` | `#b02a12`／`#a3241c` |
| `--warn-text` | `#7a4f00` | `#ffcf70` | `#7a4f00` |
| `--radius` | `2px` | `0` | 按鈕 `6px`、卡片 `10px` |

上表除了 `--radius` 都是 `themeVars(…, 'tool')` 現在就會算出來的值，照用即可，不要在樣式表再寫一次色碼。`--radius` 不在 `themeVars` 裡，在 base.css 用 `[data-mode][data-theme="…"]` 設（手機頁的 phone.css 已經是這樣做）。

**跟著主題換的**
- 底、卡片、字、線的顏色（上表）；圓角。
- 標題字：`[data-mode] h1, [data-mode] h2 { font-family: var(--f-head) }`。大數字（已報到人數 `.board-total strong`、`.stats dd`、倒數秒數、`station-counts` 的數字）用 `var(--f-num)`。內文、按鈕、表格不換字型。
- 框線：按鈕、輸入框、下拉的框用 `var(--field)`（號外 1px，另外兩個 1.5px）。主要按鈕 `background: var(--primary); color: var(--primary-text); border-color: var(--primary-edge)`。
- 頂列（控台的標題與連線狀態那一列、報到站的 `station-header`）：號外＝紙色底、下緣 `3px solid var(--text)`；轉播＝`var(--surface)` 底、下緣 `1px solid var(--border)`；摸彩券＝`var(--side)` 底、`var(--on-side)` 字。報到站頂列維持 `.look-band`（主色底）。
- 分隔線質感只有一處：摸彩券的區塊分隔用 `2px dashed`（撕線），號外用實線，轉播用 `1px` 實線。目前選中的項目（`.tabs [aria-current]`、`.scenes [aria-pressed]`、`.draw-prizes [aria-pressed]`）：`background: var(--side-now); color: var(--on-side-now)`。
- 問答選項色塊：`optionLook(i, theme)`，`QuizConsole.tsx` 要把主題傳進去（現在用預設）。`.stage-mini` 小預覽：底 `var(--ground)`、字 `var(--on-ground)`。

**固定不換的（看得清楚、按得快優先）**
- 版面與結構、字級、間距、觸控目標 ≥ 44px。這一版只換皮，不做樣板裡的三欄重排。
- 工具畫面不放紙紋、斜切色塊、缺口這些裝飾，也不加動畫。
- 狀態色與符號：報到結果卡（成功綠 `#e3f6e8`／`#1f8a3b`、已報到過黃 `#fff4d6`／`#b7791f`、查無紅 `#fde8e6`／`#b3261e`）、`.warn`、`.notice`、`.status[data-s]`、`.update-bar`、`.rehearsal-banner` 都是**固定淺色底**，三個主題一樣。做法：這些區塊自己把工具變數設回淺色那一組（`--bg:#f3ecd9; --surface:#fbf8f0; --text:#1b1a17; --muted:#5f584a; --border:#1b1a1733; --field:#1b1a17; --danger-text:#a3241c; --warn-text:#7a4f00; color:#1b1a17`），裡面的按鈕、次要字、錯誤字才都讀得到（轉播是暗底，不這樣做會變成淺字配淺底）。每種結果除了顏色還有符號（✓、!、✕），維持。
- 相機區黑底、QR 白底、logo 白底墊片（`.logo-chip`）。
- 要清掉的寫死顏色：`.error`→`var(--danger-text)`、`.warn-text`→`var(--warn-text)`、`.board-bar > span`→`var(--primary)`、`.control-bar` 的邊線→`var(--field)`、live.css 裡的 `var(--line, #ddd)`→`var(--border)`（`applyTheme` 會把 `--line` 設成舞台用的值，摸彩券下會變成淺色線配淺色底）。
- `e2e/helpers.ts` 的 `worstTextContrast` 量不到半透明底與 `::before/::after` 的字；新樣式的底色用不透明色。

**盤點 #14（報到站）**
- 掃描分頁的結果卡：出現後先蓋在相機上方、跟相機同寬，2 秒後落回相機下方（同一個 `[data-testid="result"]` 元素，只換位置，不重新朗讀）。相機與結果卡包一層 `display:grid`，蓋住時兩個放同一格（`grid-area: 1 / 1`），卡片比相機高時那一格跟著長高，不會蓋到下面的輸入框。「處理中…」也蓋在上面。
- 離線備援卡收進頂列右上角的狀態鈕：`button[data-testid="station-offline-toggle"][aria-expanded][aria-controls]`，字是「已連線／離線中」加上「N 筆待上傳」；點了在頂列下面展開原本那張卡。`[data-testid="station-offline"]` 與它的 `data-net`、`data-ready`、`data-pending` 留在常駐的外層（收起時用 `hidden`），裡面的 testid 都不改。有上傳問題（`off.problems`）或錯誤（`off.error`）時自動展開。`e2e/helpers.ts` 加一個「先打開面板」的函式，`t15`、`t17`、`layout.spec.ts:149-160` 點裡面的按鈕之前先呼叫。

字型：控台、報到站整頁套主題後會載入該主題的字型（見第 0 節）；控台離線準備時已經把活動主題的字型存進 `fafa-live-fonts` 快取，報到站的離線名單下載時也要存一份。

## 2. 後台外觀（T02e）

四選一放在活動列表的頂列，存在這台裝置：`localStorage['fafa.admin.theme']`，值是四個主題名之一，沒有或看不懂就 `roundtable`。在 `apps/web/src/main.tsx` 畫第一個畫面之前就 `applyTheme(document.documentElement, theme, null, 'admin')`，不要先閃一下預設的樣子。**admin 模式不吃主辦主色**（後台跨活動，用主題自己的預設主色：號外 `#c4301b`、轉播 `#ffd60a`、摸彩券 `#0c5a47`），活動的主色只出現在「主視覺」頁的預覽裡。

| 變數（admin） | 號外 | 轉播（亮） | 摸彩券 |
|---|---|---|---|
| `--bg`／`--surface` | `#f2ede1`／`#fbf9f4` | `#f4f5f7`／`#ffffff` | `#f3ecd9`／`#fbf8f0` |
| `--text`／`--muted` | `#17140f`／`#5b5448` | `#0d0f13`／`#5a606b` | `#1b1a17`／`#5f584a` |
| `--primary`／`--primary-text` | `#17140f`／`#f2ede1` | `#0d0f13`／`#ffffff` | `#0c5a47`／`#f6efdd` |
| 頂列 `--side`／`--on-side` | 紙色／墨 | `#0d0f13`／`#f4f5f7` | 主色／米 |
| 目前項目 `--side-now`／`--on-side-now` | 墨／紙 | `#ffd60a`／`#0d0f13` | 米／墨 |

這些也是 `themeVars(theme, null, 'admin')` 現成的值（`--border`：號外 `#17140f33`、轉播 `#d5d7dc`、摸彩券 `#1b1a1733`；`--field` 都是各自的墨色）。轉播的後台是亮的（長時間看表格），只有頂列是暗的；控台與報到站才是整頁暗色。

**跟著外觀換的**：頂列與目前分頁（上表）、`h1`／`h2` 的 `--f-head`、統計數字的 `--f-num`、按鈕與輸入框的框（`--field`）、圓角、表頭（號外：上 `3px`、下 `1px` 墨線、字用 `--muted`；轉播：`--side` 底配 `--on-side` 字；摸彩券：下緣 `2px dashed`）、標籤 `.tag`（號外方角細框、轉播方角、摸彩券 `999px`）。

**固定不換的**：表單的排法與欄位大小、表格的行高與欄寬、錯誤與提醒的顏色（`--danger-text`、`--warn-text` 與第 1 節的固定淺色區塊）、危險按鈕、後台維持現在的上方分頁結構（不改成樣板的側欄，改結構另外排）。

**「?」說明（盤點 #10）**：一個共用元件，`button[aria-expanded][aria-describedby]` 加一塊 `role="tooltip"` 的說明。滑鼠移上去、鍵盤 focus、點一下（手機也是點一下）都會顯示；Esc、點別處、失去焦點會收起來；觸控範圍 44px；說明框不能超出畫面右邊（320 寬要測）。底 `var(--text)`、字 `var(--bg)`。每個區塊標題下面只留「不看會做錯」的那一句，其餘說明收進「?」。

## 3. 還沒定案、暫時這樣做的

- 沒選主色的活動跟著主題的預設主色（U130）；主題按「儲存主題」才存（U131）。
- 舞台沒做設計稿上的員工編號、獎項跑馬燈、作答進度點（U132）；舞台底下一行的短字（U133）；有背景圖時內容往內縮（U134）。
- 手機頁：作答時收起活動名稱與報到卡，只留離線提醒、中獎條與答案鈕；中獎條上的獎項名稱太長用刪節號（展開看全名）；桌次沒填顯示「現場安排」；號外的大數字在手機上是系統 Didot，比舞台細。
- 彩排分身只在建立當下帶走主題；主視覺頁三張縮圖用系統字型。
- 報到站在手機上也會載入主題字型（號外 1.15 MB）。如果現場網路慢，可以改成報到站只載小檔、中文大標用系統字型。
