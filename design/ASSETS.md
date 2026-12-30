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
| `fafa-round-400.woff2` | Huninn 粉圓 | 400 | 主辦可選的字體；同 `fafa-sans-900` 的字表（字型沒有的字由系統黑體補） | 1.08 MB | SIL OFL 1.1（`OFL-Huninn.txt`） | github.com/google/fonts `ofl/huninn` |
| `fafa-kai-700.woff2` | LXGW WenKai TC 霞鶩文楷 | 700 | 主辦可選的字體；同 `fafa-sans-900` 的字表（字型沒有的字由系統黑體補） | 1.67 MB | SIL OFL 1.1（`OFL-LXGWWenKaiTC.txt`） | github.com/google/fonts `ofl/lxgwwenkaitc` |
| `fafa-hand-400.woff2` | Iansui 芫荽 | 400 | 主辦可選的字體；同 `fafa-sans-900` 的字表（字型沒有的字由系統黑體補） | 1.47 MB | SIL OFL 1.1（`OFL-Iansui.txt`） | github.com/google/fonts `ofl/iansui` |
| `fafa-poster-400.woff2` | WDXL Lubrifont TC 滑油字 | 400 | 主辦可選的字體；同 `fafa-sans-900` 的字表（字型沒有的字由系統黑體補） | 1.15 MB | SIL OFL 1.1（`OFL-WDXLLubrifontTC.txt`） | github.com/google/fonts `ofl/wdxllubrifonttc` |
| `fafa-sample-sans-1.woff2`、`fafa-sample-serif-1.woff2`、`fafa-sample-round-1.woff2`、`fafa-sample-kai-1.woff2`、`fafa-sample-hand-1.woff2`、`fafa-sample-poster-1.woff2` | 由上面六個再裁 | — | 只有「年終尾牙 88」，後台挑字體時的字樣 | 各約 2 KB | 同來源字型 | 同上 |

- 做法：可變字型取單一粗細，再用 fonttools 只留上面的字，存成 woff2。字表以外的字（少見的姓名用字）由系統字型補上，字形會略不同但不會缺字。
- 檔名改過（OFL 規定改動後的字型不能沿用保留名稱），授權檔與字型放在一起。

## 舞台提示音的備援（2026-12-21，T11；2026-12-30 起平常改放錄音）

平常放錄音檔（6 個，和氣氛音效一起登記在最後一節）。檔案還沒下載好或壞了，才由程式當場合成下表的聲音，不會沒聲音。合成的部分在 `apps/live/src/sound.ts` 的 `SOUND_NOTES`，自製、沒有授權問題。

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

全部來自 Freesound，授權都是 CC0 1.0（放棄著作權，可商用、不必標示）。2026-12-30 逐一打開原始頁面確認，每一頁的內容當天另存一份，放在非公開的內部資料夾。剪頭尾、調到一致的響度後轉成 AAC。

| 檔案 | 用途 | 來源（上傳者） |
|---|---|---|
| `applause-724c21da.m4a` | 掌聲 | [Applause (Theatre Audience - Indoors)](https://freesound.org/people/christos71/sounds/807725/)（christos71） |
| `cheer-02757bc9.m4a` | 歡呼 | [50 People Cheering and Applauding Then Trailing Off and Stopping - 37 Seconds](https://freesound.org/people/3to1video/sounds/845594/)（3to1video） |
| `drumroll-901b9105.m4a` | 鼓聲 | [16 Second Drum Roll with Cymbal Accent.aiff](https://freesound.org/people/MissloonerVoiceOver255/sounds/577613/)（MissloonerVoiceOver255） |
| `fanfare-787490c5.m4a` | 號角 | [Success Fanfare Trumpets](https://freesound.org/people/FunWithSound/sounds/456966/)（FunWithSound） |
| `boom-660c2b76.m4a` | 禮炮 | [Balloon Pop / Christmas cracker / Confetti Cannon](https://freesound.org/people/Breviceps/sounds/458398/)（Breviceps）＋[crash Zildjian 16 inches bassized very long](https://freesound.org/people/Logicogonist/sounds/807998/)（Logicogonist） |
| `correct-51b58020.m4a` | 答對 | [Correct Answer Ding](https://freesound.org/people/Qvantor/sounds/878603/)（Qvantor） |
| `wrong-71cad432.m4a` | 答錯 | [Wrong Buzzer](https://freesound.org/people/KevinVG207/sounds/331912/)（KevinVG207） |
| `trombone-f243d12c.m4a` | 可惜 | [wah wah sad trombone.wav](https://freesound.org/people/kirbydx/sounds/175409/)（kirbydx） |
| `cue-tick-41b45eb1.m4a` | 抽獎滾動的喀聲 | [Wheel Spin Click Slow Down.wav](https://freesound.org/people/pooky1/sounds/398235/)（pooky1） |
| `cue-reveal-fe0ff08f.m4a` | 揭曉 | [Ta-Da Fanfare](https://freesound.org/people/Qvantor/sounds/878609/)（Qvantor）＋[crash Zildjian 16 inches bassized very long](https://freesound.org/people/Logicogonist/sounds/807998/)（Logicogonist） |
| `cue-count-cd85258d.m4a` | 倒數 | [Ticking Timer 10 Sec.wav](https://freesound.org/people/LilMati/sounds/487724/)（LilMati），加上自己合成的 880 Hz 短音 |
| `cue-go-f8432e9e.m4a` | 開始作答 | [Correct Bell](https://freesound.org/people/Fupicat/sounds/538147/)（Fupicat） |
| `cue-end-452255ae.m4a` | 時間到 | [Low Gong Hit](https://freesound.org/people/Qvantor/sounds/879271/)（Qvantor） |
| `cue-answer-828544a1.m4a` | 公布答案 | [Tada Fanfare A](https://freesound.org/people/plasterbrain/sounds/397355/)（plasterbrain） |

### 背景音樂：名曲與 CC0 曲（2026-12-30，T58）

作曲者都過世超過 100 年；錄音只用現代演奏、錄音者放棄權利或標示公有領域的。2026-12-30 確認，每一頁的內容當天另存一份，放在非公開的內部資料夾。剪成一段、拉近大小聲後轉成 AAC。

| 檔案 | 曲名 | 錄音來源 | 授權 |
|---|---|---|---|
| `spring-7cb378f4.m4a` | 春（四季）（韋瓦第） | [The Modena Chamber Orchestra](https://commons.wikimedia.org/wiki/File:The_Modena_Chamber_Orchestra_-_Vivaldi%27s_Spring%2C_RV_269_-_I._Allegro.ogg) | Public Domain Mark（權利人標示；Musopen） |
| `morning-078a85ee.m4a` | 清晨（皮爾金）（葛利格） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `picnic-32d1ff24.m4a` | 塞納河畔野餐（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/picnic-on-the-seine-euro-vacation-sounds/picnic-on-the-seine/) | CC0 1.0 |
| `mountain-king-c2e1588a.m4a` | 山魔王的宮殿（葛利格） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `anitra-31dbe8c6.m4a` | 安妮特拉之舞（葛利格） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `jazzy-detective-11b5eb76.m4a` | 爵士偵探（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/Royalty-Free_Soundtrack_Music_Album_Two/jazzy-detective/) | CC0 1.0 |
| `sneaky-5bc46e4f.m4a` | 躡手躡腳（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/hide-and-sneak/sneaky-detective/) | CC0 1.0 |
| `finale-1812-f5c7db67.m4a` | 1812 序曲（柴可夫斯基） | [Skidmore College Orchestra，經 Musopen](https://commons.wikimedia.org/wiki/File:Pyotr_Ilyich_Tchaikovsky_-_1812_overture.ogg) | 權利人放棄權利（維基核對過來信） |
| `magic-flute-f4120c0a.m4a` | 魔笛序曲（莫札特） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `gameshow-6bf09ccc.m4a` | 綜藝開獎（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/Public_Domain_Soundtrack_Music_Album_One/gameshow-brazz/) | CC0 1.0 Universal |
| `mozart40-fda0d940.m4a` | 第 40 號交響曲（莫札特） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `saltarello-67390eb2.m4a` | 義大利交響曲（孟德爾頌） | [Musopen Symphony Orchestra](https://commons.wikimedia.org/wiki/File:Mendelssohn%2C_Symphony_No._4_in_A_Major%2C_Op._90_%27Italian%27_-_IV._Saltarello_%28Presto%29.ogg) | CC0（Creative Commons Zero, Public Domain Dedication） |
| `agent-8a9e3a2e.m4a` | 特務搖滾（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/Public_Domain_Soundtrack_Music_Album_One/secret-agent-rock/) | CC0 1.0 |
| `heroes-f3bde146.m4a` | 英雄凱旋（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/singles/triumph-of-heroes/) | CC0 1.0 Universal |
| `spring-dance-8fba27fc.m4a` | 春之舞（四季）（韋瓦第） | [The Modena Chamber Orchestra](https://commons.wikimedia.org/wiki/File:The_Modena_Chamber_Orchestra_-_Vivaldi%27s_Spring%2C_RV_269_-_III._Allegro.ogg) | Public Domain Mark（權利人標示；Musopen） |
| `vista-fcd33d1e.m4a` | 壯麗遠景（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/making-soundtracks-is-easy/epic-vista-moving-orchestral-electronic-commercial-soundtrack-music/) | CC0 1.0 |
| `can-can-845e6035.m4a` | 康康舞曲（奧芬巴哈） | [Musopen](https://commons.wikimedia.org/wiki/File:Offenbach_-_Orpheus_in_the_Underworld_-_Overture%2C_Can_Can_section.ogg) | Public Domain（Commons：Public Domain Dedication；Musopen） |
| `figaro-94a0535b.m4a` | 費加洛婚禮序曲（莫札特） | [Musopen（Musopen Symphony／Kickstarter 錄音）](https://archive.org/details/MusopenCollectionAsFlac) | [CC0 1.0](https://archive.org/details/MusopenKickstarterRecordings)（同一批錄音，Musopen 創辦人上傳；左邊的下載頁標 Public Domain Mark） |
| `boogie-e629a202.m4a` | 布吉舞曲（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/eurodisco-party-heaven/born-to-boogie/) | CC0 1.0 |
| `disco-222c39bd.m4a` | 迪斯可派對（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/eurodisco-party-heaven/party-party-disco-party/) | CC0 1.0 Universal |
| `serenade-3b473765.m4a` | 新星小夜曲（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/picnic-on-the-seine-euro-vacation-sounds/nova-serenade/) | CC0 1.0 |
| `hopeful-527a6b91.m4a` | 充滿希望（John Bartmann） | [John Bartmann](https://freemusicarchive.org/music/John_Bartmann/Royalty-Free_Soundtrack_Music_Album_Two/hopeful-start/) | CC0 1.0 Universal |
| `bubbles-2dcf324d.m4a` | 泡泡（HoliznaCC0） | [HoliznaCC0](https://freemusicarchive.org/music/holiznacc0/public-domain-lofi/bubbles-lofi-bright-relaxed/) | CC0 1.0 |

- 外來曲子只收放棄著作權（CC0）或錄音者標示公有領域的，逐首打開原始頁面確認後，在這裡登記作者、網址、確認日期。
- 循環曲的檔案前後各多 0.25 秒繞回去的內容，播放時從 0.25 秒開始循環一整圈，壓縮造成的幾毫秒位移不會讓接頭斷掉。
