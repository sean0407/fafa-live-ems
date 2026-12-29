# 素材登記

圖片、字型、音效只用自製或可商用授權的。新增素材時在這裡登記來源與授權。

## 字型（2026-12-21）

放在 `apps/api/public/fonts/`，網址 `/fonts/<檔名>`。只給舞台、控台、報到站與後台用；參加者手機頁不載入（體積預算 150 KB），一律用系統字型。

| 檔案 | 原始字型 | 粗細 | 收錄的字 | 大小 | 授權 | 來源 |
|---|---|---|---|---|---|---|
| `fafa-serif-900.woff2` | Noto Serif TC | 900 | Big5 常用字 5,401 字、英數、標點、全形符號 | 1.15 MB | SIL OFL 1.1（`OFL-NotoTC.txt`） | github.com/google/fonts `ofl/notoseriftc` |
| `fafa-sans-900.woff2` | Noto Sans TC | 900 | 同上 | 0.87 MB | SIL OFL 1.1（`OFL-NotoTC.txt`） | github.com/google/fonts `ofl/notosanstc` |
| `fafa-site-900-5.woff2` | Noto Sans TC（由 `fafa-sans-900.woff2` 再裁） | 900 | 只有官網標題與動畫用到的字（`apps/api/src/site/font-chars.ts`）與英數標點 | 76 KB | SIL OFL 1.1（`OFL-NotoTC.txt`） | 同上，`pyftsubset` 裁出 |
| `fafa-site-serif-900-1.woff2` | Noto Serif TC（由 `fafa-serif-900.woff2` 再裁） | 900 | 「摸彩箱」風格：只有官網標題與動畫用到的字（`apps/api/src/site/font-chars.ts`）與英數標點 | 105 KB | SIL OFL 1.1（`OFL-NotoTC.txt`） | 同上，`pyftsubset` 裁出 |
| `fafa-condensed-600.woff2` | Oswald | 600 | 英數與常用標點 | 8 KB | SIL OFL 1.1（`OFL-Oswald.txt`） | github.com/google/fonts `ofl/oswald` |
| `fafa-slab-800.woff2` | Roboto Slab | 800 | 英數與常用標點 | 14 KB | Apache 2.0（`LICENSE-RobotoSlab-Apache-2.0.txt`） | github.com/google/fonts `apache/robotoslab` |

- 做法：可變字型取單一粗細，再用 fonttools 只留上面的字，存成 woff2。字表以外的字（少見的姓名用字）由系統字型補上，字形會略不同但不會缺字。
- 檔名改過（OFL 規定改動後的字型不能沿用保留名稱），授權檔與字型放在一起。

## 舞台提示音（2026-12-21，T11）

下表這幾種提示音沒有音檔（背景音樂與氣氛音效另有 13 個音檔，登記在最後一節）。由程式當場合成（瀏覽器內建的 Web Audio，`apps/live/src/sound.ts` 的 `SOUND_NOTES`），自製、沒有授權問題，離線時也播得出來，不佔下載量。

| 聲音 | 什麼時候 | 做法 |
|---|---|---|
| 喀 | 抽獎滾動中，每 0.12 秒 | 1400 Hz 方波 0.03 秒 |
| 揭曉 | 抽獎揭曉 | 上行琶音 C5–E5–G5，收在 C6／E6 長音 |
| 倒數 | 問答預備倒數、作答最後 5 秒，每秒一聲 | 880 Hz 0.12 秒 |
| 開始 | 開始作答 | 1320 Hz 0.28 秒 |
| 時間到 | 作答時間結束 | 330 → 247 Hz 低音 |
| 公布答案 | 個人與舞台模式公布答案 | 784 → 1175 Hz |

## 官網的產品畫面（2026-12-22，T28）

放在 `apps/api/public/site/`，網址 `/site/<檔名>`，只給官網首頁用：網頁先放這些圖，能操作的示範（`apps/site`）載入後會換掉。全部是產品自己的畫面：`node scripts/site-shots.mjs` 用樣張頁與實際的手機頁拍下來再轉成 WebP，沒有外部素材；姓名、獎項、活動是虛構的，兌獎 QR 是假的內容。

- 檔名是「名稱-寬度-內容指紋」，內容變了檔名就變（瀏覽器會把圖留一個星期）。舞台、手機頁改版後重跑一次：檔案與 `apps/api/src/site/shots.ts` 會一起更新，換下來的舊檔會列出來，要刪掉。畫面沒變的會沿用原本的檔案。
- 單張 80 KB、全部合計 500 KB 以內，`apps/api/test/site.test.ts` 會檢查。

| 名稱 | 畫面 | 寬度 | 大小 |
|---|---|---|---|
| `stage-draw` | 舞台：抽獎揭曉（圓桌） | 750、1400 | 22、46 KB |
| `stage-draw-ticket` | 舞台：抽獎揭曉（摸彩券） | 750 | 19 KB |
| `stage-draw-newspaper` | 舞台：抽獎揭曉（號外） | 750 | 14 KB |
| `stage-draw-broadcast` | 舞台：抽獎揭曉（轉播） | 750 | 14 KB |
| `phone-checkin` | 手機：已報到與桌次 | 560 | 20 KB |
| `phone-prize` | 手機：中獎、兌獎 QR 與領獎說明 | 560 | 24 KB |
| `phone-answer` | 手機：作答 | 560 | 17 KB |
| `share` | 分享到聊天軟體與社群時的預覽圖：官網首屏（JPEG，高 630） | 1200 | 60 KB |

## 立體場景（2026-12-24）

官網與現場大螢幕的宴會廳、LED 牆、摸彩箱都由程式當場畫出來（`packages/scenes`），沒有外部模型或貼圖。用到的函式庫是 three（MIT）與 matter-js（MIT），授權聲明跟著各個前端的 `license.md` 一起放上網。

後台「外觀」挑主題的三張縮圖在 `apps/web/src/stage-style/`（`hall.webp` 21 KB、`wall.webp` 11 KB、`box.webp` 27 KB），從樣張頁拍下來的產品畫面，活動名稱是虛構的。

`icon.svg` 是網頁分頁上的小圖示（自己畫的圓桌：一張桌子、一圈座位），官網、後台、控台、手機頁共用。

## Google 登入按鈕（2026-12-24）

登入頁「使用 Google 帳戶登入」上的 G 是 Google 的商標，照 Google 的登入品牌規定使用（developers.google.com/identity/branding-guidelines）：標準四色、白底、不改形狀與顏色，按鈕底色 `#FFFFFF`、框線 `#747775`、字色 `#1F1F1F`。畫在 `apps/web/src/Login.tsx`，只用在登入按鈕，不當作合作或推薦的標示。

## 彩排假資料的圖片（2026-12-22，T27）

放在 `scripts/rehearsal/`，只給 `npm run seed:rehearsal` 建立的假活動用，不隨產品部署。全部自製（用 HTML 畫好再截圖），沒有真人、商標或外部素材；文字用上面的 `fafa-sans-900`。

| 檔案 | 用途 | 尺寸 | 大小 |
|---|---|---|---|
| `stage-program.jpg` | 舞台圖片：橫式節目表 | 1920×1080 | 119 KB |
| `stage-portrait.jpg` | 舞台圖片：直式，四個角有色塊，用來看有沒有被裁到 | 1080×1920 | 74 KB |
| `quiz-circles.png` | 題目圖片：7 個圓 | 1000×560 | 20 KB |
| `quiz-shape.png` | 題目圖片：三角形 | 1000×560 | 6 KB |

## 背景音樂與氣氛音效（2026-12-25，T45、T48）

放在 `apps/api/public/music/`，檔名帶內容指紋。清單與推薦在 `packages/core/src/music.ts`。

| 檔案 | 用途 | 來源與授權 |
|---|---|---|
| `starlight-9a38a0f8.m4a` | 背景音樂「星光」 | 自製，程式合成（加減法合成與雜訊，沒有取樣別人的錄音），權利歸本專案 |
| `spotlight-7d49fd4a.m4a` | 背景音樂「聚光燈」 | 同上 |
| `triumph-f019b5fa.m4a` | 背景音樂「凱旋」 | 同上 |
| `suspense-4c9a0cd7.m4a` | 背景音樂「懸念」 | 同上 |
| `quickfire-51eb932b.m4a` | 背景音樂「搶答」 | 同上 |

### 音效：真的錄音（2026-12-30，T58）

全部來自 Freesound，授權都是 CC0 1.0（放棄著作權，可商用、不必標示）。2026-12-30 逐一打開原始頁面確認，授權頁另存一份。剪頭尾、調到一致的響度後轉成 AAC。

| 檔案 | 用途 | 來源（上傳者） |
|---|---|---|
| `applause-724c21da.m4a` | 掌聲 | [Applause (Theatre Audience - Indoors)](https://freesound.org/people/christos71/sounds/807725/)（christos71） |
| `cheer-02757bc9.m4a` | 歡呼 | [50 People Cheering and Applauding Then Trailing Off and Stopping - 37 Seconds](https://freesound.org/people/3to1video/sounds/845594/)（3to1video） |
| `drumroll-901b9105.m4a` | 鼓聲 | [16 Second Drum Roll with Cymbal Accent.aiff](https://freesound.org/people/MissloonerVoiceOver255/sounds/577613/)（MissloonerVoiceOver255） |
| `fanfare-e169c29a.m4a` | 號角 | [Real Trumpet Fanfare 1](https://freesound.org/people/qubodup/sounds/855457/)（qubodup） |
| `boom-660c2b76.m4a` | 禮炮 | [Balloon Pop / Christmas cracker / Confetti Cannon](https://freesound.org/people/Breviceps/sounds/458398/)（Breviceps）＋[crash Zildjian 16 inches bassized very long](https://freesound.org/people/Logicogonist/sounds/807998/)（Logicogonist） |
| `correct-51b58020.m4a` | 答對 | [Correct Answer Ding](https://freesound.org/people/Qvantor/sounds/878603/)（Qvantor） |
| `wrong-71cad432.m4a` | 答錯 | [Wrong Buzzer](https://freesound.org/people/KevinVG207/sounds/331912/)（KevinVG207） |
| `trombone-f243d12c.m4a` | 可惜 | [wah wah sad trombone.wav](https://freesound.org/people/kirbydx/sounds/175409/)（kirbydx） |
| `cue-tick-41b45eb1.m4a` | 抽獎滾動的喀聲 | [Wheel Spin Click Slow Down.wav](https://freesound.org/people/pooky1/sounds/398235/)（pooky1） |
| `cue-reveal-fe0ff08f.m4a` | 揭曉 | [Ta-Da Fanfare](https://freesound.org/people/Qvantor/sounds/878609/)（Qvantor）＋[crash Zildjian 16 inches bassized very long](https://freesound.org/people/Logicogonist/sounds/807998/)（Logicogonist） |
| `cue-count-461f0322.m4a` | 倒數 | [Ticking Timer 10 Sec.wav](https://freesound.org/people/LilMati/sounds/487724/)（LilMati） |
| `cue-go-f8432e9e.m4a` | 開始作答 | [Correct Bell](https://freesound.org/people/Fupicat/sounds/538147/)（Fupicat） |
| `cue-end-452255ae.m4a` | 時間到 | [Low Gong Hit](https://freesound.org/people/Qvantor/sounds/879271/)（Qvantor） |
| `cue-answer-828544a1.m4a` | 公布答案 | [Tada Fanfare A](https://freesound.org/people/plasterbrain/sounds/397355/)（plasterbrain） |

- 外來曲子只收放棄著作權（CC0）的，逐首打開原始頁面確認後，在這裡登記作者、網址、確認日期。
- 循環曲的檔案前後各多 0.25 秒繞回去的內容，播放時從 0.25 秒開始循環一整圈，壓縮造成的幾毫秒位移不會讓接頭斷掉。
