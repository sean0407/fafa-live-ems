import { expect, test, type Page } from '@playwright/test';
import { makePng } from '../apps/api/test/png';
import { addAttendee, createEvent, csvFile, dbAdmin, expectMobileLayoutOk, loginAndCreateOrg, takeControl, openTab, openAdmin } from './helpers';

const shot = async (page: Page, name: string) => { if (process.env.FAFA_SHOT) await page.screenshot({ path: `${process.env.FAFA_SHOT}/${name}.png` }); };

// T12：題庫（AC-QUZ-01）、個人模式整場（AC-QUZ-02、03、04、06）、選項的字母形狀顏色（AC-UXD-04）。
// 控台＋舞台＋5 支手機走完一整場：出題、作答、公布、排行榜、取消倒數、提前結束、作廢、頒獎台、結束。

const NAMES = ['王小明', '李小華', '陳大文', '林美玲', '張志豪'];
const Q1 = '公司今年成立第幾年？';
const Q2 = '尾牙在晚上舉行';
const SLOW = { timeout: 25_000 };
// 選項故意寫長（四個都長、題目有圖），舞台要放得進畫框
const OPTS = ['大約 10 年，從第一間辦公室開始算起的年資', '整整 15 年，今年剛好是十五週年的慶祝活動', '已經 20 年了，比大部分員工的年資都還要長', '還不到 5 年，是一間相當年輕的新創公司喔'];

/** 舞台畫面上這些東西都在 16:9 畫框裡（沒有被切掉）。 */
async function inFrame(stage: Page, selector: string): Promise<boolean> {
  return stage.evaluate((sel) => {
    const frame = document.querySelector('.stage-frame')!.getBoundingClientRect();
    const els = Array.from(document.querySelectorAll(sel));
    return els.length > 0 && els.every((el) => {
      const b = el.getBoundingClientRect();
      return b.top >= frame.top - 1 && b.bottom <= frame.bottom + 1 && b.left >= frame.left - 1 && b.right <= frame.right + 1;
    });
  }, selector);
}

test('問答：後台建題庫 → 控台開始 → 舞台出題、5 支手機作答 → 公布、排行榜、作廢、頒獎台、結束', async ({ browser }) => {
  test.setTimeout(180_000);
  const organizer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await organizer.newPage();
  const eventName = `問答 ${Date.now()}`;
  await loginAndCreateOrg(page);
  await createEvent(page, eventName);
  for (const [i, name] of NAMES.entries()) await addAttendee(page, { name, employeeNo: `Q00${i + 1}` });
  await openAdmin(page, 'roster');
  const links = await page.getByTestId('personal-link').evaluateAll((els) => els.map((e) => (e as HTMLAnchorElement).href));
  const eventId = (await dbAdmin('select id from events where name = $1', [eventName]))[0]!.id as string;

  // ---- 後台：新增題庫、一題一題加、調整順序 ----
  const panel = page.getByTestId('quiz-panel');
  await openAdmin(page, 'quiz');
  await panel.getByLabel('新題庫的名稱').fill('暖身題');
  await panel.getByRole('button', { name: '新增題庫' }).click();
  const editor = panel.getByTestId('quiz-editor');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: '加一題' }).click();
  await editor.getByLabel('第 1 題的題型').selectOption('truefalse');
  await editor.getByLabel('第 1 題的題目').fill(Q2);
  await editor.getByLabel('第 1 題的作答時間').fill('5');
  await editor.getByLabel('第 1 題的分數').selectOption('double');
  await editor.getByLabel('第 1 題的正確答案是 A').check();
  await editor.getByRole('button', { name: '加一題' }).click();
  await editor.getByLabel('第 2 題的題目').fill(Q1);
  await editor.getByLabel('第 2 題的選項 A').fill(OPTS[0]!);
  await editor.getByLabel('第 2 題的選項 B').fill(OPTS[1]!);
  await editor.getByRole('button', { name: '加一個選項' }).click();
  await editor.getByLabel('第 2 題的選項 C').fill(OPTS[2]!);
  await editor.getByRole('button', { name: '加一個選項' }).click();
  await editor.getByLabel('第 2 題的選項 D').fill(OPTS[3]!);
  await editor.getByLabel('第 2 題的正確答案是 B').check();
  await editor.getByLabel('第 2 題的作答時間').fill('5');
  // 第 2 題移到第 1 題
  await editor.getByRole('button', { name: '第 2 題往前移' }).click();
  await editor.getByRole('button', { name: '儲存題目' }).click();
  await expect(editor.getByRole('status')).toContainText('已儲存 2 題');
  const saved = await dbAdmin('select q.text, q.answer, q.time_limit, q.points from questions q join quizzes z on z.id = q.quiz_id where z.event_id = $1 order by q.position', [eventId]);
  expect(saved).toEqual([
    { text: Q1, answer: 1, time_limit: 5, points: 'standard' },
    { text: Q2, answer: 0, time_limit: 5, points: 'double' },
  ]);

  // Excel／CSV 匯入：有錯就整份不匯入並指出列號；改好再匯入
  const fileInput = editor.getByTestId('quiz-import-file');
  const header = ['題目', '題型', '選項A', '選項B', '選項C', '選項D', '正確答案', '秒數', '分數'];
  await fileInput.setInputFiles(csvFile('題庫.csv', [header, ['第三題', '單選', '甲', '乙', '', '', 'C', '10', '標準']]));
  await expect(editor.getByTestId('quiz-import-problems')).toContainText('第 2 列');
  await fileInput.setInputFiles(csvFile('題庫.csv', [header, ['匯入的題目', '單選', '甲', '乙', '', '', 'B', '', '不計分']]));
  await expect(editor.getByTestId('question-row')).toHaveCount(3);
  // 手機寬度：題庫編輯也不能橫向捲動
  await page.setViewportSize({ width: 320, height: 700 });
  await expectMobileLayoutOk(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  // 匯入的不要：刪掉再存（只留兩題）
  await editor.getByRole('button', { name: '刪除第 3 題' }).click();
  await editor.getByRole('button', { name: '儲存題目' }).click();
  await expect(editor.getByRole('status')).toContainText('已儲存 2 題');

  // 審查回歸：別人在這期間加了一題（版本變了），這裡換圖片之後畫面要換成最新的，下次存檔才不會蓋掉別人的
  const quizId = (await dbAdmin('select id from quizzes where event_id = $1', [eventId]))[0]!.id as string;
  await dbAdmin(`insert into questions (org_id, event_id, quiz_id, position, kind, text, options, answer, time_limit, points)
    select org_id, event_id, id, 3, 'truefalse', '別人加的題目', '["對","錯"]'::jsonb, 0, 10, 'standard' from quizzes where id = $1`, [quizId]);
  await dbAdmin('update quizzes set version = version + 1 where id = $1', [quizId]);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), editor.getByRole('button', { name: '加圖片：第 1 題' }).click()]);
  await chooser.setFiles({ name: 'q.png', mimeType: 'image/png', buffer: Buffer.from(makePng(160, 90, (x, y) => [x % 256, y % 256, 90])) });
  await expect(editor.getByTestId('question-row')).toHaveCount(3);
  await expect(editor.getByLabel('第 3 題的題目')).toHaveValue('別人加的題目');
  await editor.getByRole('button', { name: '刪除第 3 題' }).click();
  await editor.getByRole('button', { name: '儲存題目' }).click();
  // 等存完（「關閉」在存檔中是灰的）
  await expect(editor.getByRole('button', { name: '關閉' })).toBeEnabled();
  await expect(editor.getByRole('button', { name: '儲存題目' })).toBeDisabled();
  await expect(editor.getByTestId('question-row')).toHaveCount(2);
  // 審查回歸：有沒儲存的修改時按「新增題庫」，先問；按取消就留在原本的編輯器，修改還在
  await editor.getByLabel('題庫名稱').fill('暖身題（改）');
  await panel.getByLabel('新題庫的名稱').fill('另一份');
  const asked: string[] = [];
  page.once('dialog', (d) => { asked.push(d.message()); void d.dismiss(); });
  await panel.getByRole('button', { name: '新增題庫' }).click();
  await expect.poll(() => asked.length).toBe(1);
  await expect(editor.getByLabel('題庫名稱')).toHaveValue('暖身題（改）');
  await expect(panel.getByTestId('quiz-row')).toHaveCount(1);
  await editor.getByRole('button', { name: '放棄修改' }).click();
  await expect(editor.getByLabel('題庫名稱')).toHaveValue('暖身題');
  await panel.getByLabel('新題庫的名稱').fill('');
  await editor.getByRole('button', { name: '關閉' }).click();
  await expect(panel.getByTestId('quiz-row')).toContainText('2 題');

  // ---- 開放報到，開控台與舞台，5 支手機 ----
  await openAdmin(page, 'live');
  await page.getByRole('button', { name: '開放報到' }).click();
  await page.getByRole('button', { name: '確定開放報到' }).click();
  const [consolePage] = await Promise.all([organizer.waitForEvent('page'), page.getByRole('link', { name: '開啟控台' }).click()]);
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  // 掛好再重新整理，才收得到這一條連線的每一則
  const consoleFrames: string[] = [];
  consolePage.on('websocket', (ws) => ws.on('framereceived', (f) => consoleFrames.push(String(f.payload))));
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await takeControl(consolePage);
  const [stagePage] = await Promise.all([organizer.waitForEvent('page'), consolePage.getByTestId('console-top').getByRole('button', { name: '開啟舞台視窗' }).click()]);
  await stagePage.setViewportSize({ width: 1920, height: 1080 });
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-online', 'true');

  const phones: Page[] = [];
  const frames: string[] = [];
  for (const [i, link] of links.entries()) {
    const ctx = await browser.newContext({ viewport: { width: i === 0 ? 320 : 375, height: 700 }, isMobile: true });
    // 兩支手機的時鐘快、慢 10 分鐘：倒數與出題要照伺服器的時間，和別人同時開始（AC-QUZ-04）
    const skew = i === 1 ? 600_000 : i === 2 ? -600_000 : 0;
    if (skew) await ctx.addInitScript((ms) => { const real = Date.now.bind(Date); Date.now = () => real() + ms; }, skew);
    const phone = await ctx.newPage();
    phone.on('websocket', (ws) => ws.on('framereceived', (f) => frames.push(String(f.payload))));
    await phone.goto(link);
    await expect(phone.getByTestId('attendee-scene')).toBeVisible();
    phones.push(phone);
  }

  // ---- 控台開始：舞台與手機進大廳 ----
  await openTab(consolePage, 'quiz');
  const qc = consolePage.getByTestId('quiz-console');
  await expect(qc.getByTestId('quiz-pick')).toContainText('暖身題（2 題）');
  // 排行榜選前 10 名（預設前 5 名），後面才看得到 12 位並列
  await qc.getByTestId('quiz-top').selectOption('10');
  await qc.getByTestId('quiz-start').click();
  await expect(stagePage.getByTestId('stage-scene')).toHaveAttribute('data-scene', 'quiz');
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'lobby');
  for (const phone of phones) await expect(phone.getByTestId('attendee-quiz')).toHaveAttribute('data-phase', 'lobby');

  // ---- 第 1 題：連點兩下只出一題 ----
  await qc.getByTestId('quiz-main').dblclick();
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'ready');
  await expect(qc.getByTestId('quiz-phase')).toHaveText('預備倒數');
  await expect(phones[0]!.getByTestId('quiz-ready')).toBeVisible();
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'open', SLOW);
  await expect(stagePage.getByTestId('stage-quiz-text')).toHaveText(Q1);
  await expect(qc.getByTestId('quiz-question')).toHaveText(Q1);
  await expect(qc.getByTestId('quiz-answer')).toHaveCount(1); // 控台看得到正解
  await expect(stagePage.getByTestId('stage-quiz-right')).toHaveCount(0); // 舞台還沒有
  // 手機只有選項按鈕（字母、形狀、顏色、文字），沒有題目
  await Promise.all(phones.map((phone, i) => expect(phone.getByTestId('quiz-option'), `第 ${i + 1} 支手機和舞台同時出題`).toHaveCount(4, { timeout: 4_000 })));
  await expect(phones[0]!.getByTestId('attendee-quiz')).not.toContainText(Q1);
  const opt = phones[0]!.getByTestId('quiz-option').first();
  await expect(opt.locator('.qopt-letter')).toHaveText('A');
  await expect(opt.locator('.qshape')).toHaveAttribute('data-shape', 'circle');
  await expectMobileLayoutOk(phones[0]!);
  await shot(phones[0]!, 't12-phone-open-320');
  await shot(stagePage, 't12-stage-open');
  // 舞台 1920：題目、圖片與四個長選項都在畫框裡（審查回歸：有圖加長選項時最下面一排被切掉）
  await expect(stagePage.locator('.quiz-image')).toBeVisible();
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-image, .quiz-opt'), '舞台的題目或選項超出畫框').toBe(true);

  // 3 位答對（B）、1 位答錯（A）、1 位沒答；答過的不能改
  for (const i of [0, 1, 2]) await phones[i]!.getByTestId('quiz-option').nth(1).click();
  await phones[3]!.getByTestId('quiz-option').nth(0).click();
  for (const i of [0, 1, 2, 3]) await expect(phones[i]!.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
  await expect(phones[0]!.getByTestId('quiz-option')).toHaveCount(0);
  await expect(qc.getByTestId('quiz-count')).toContainText('4', SLOW);
  await expect(stagePage.getByTestId('stage-quiz-count')).toContainText('4', SLOW);

  // 時間到 → 收答案計分 → 截止；公布答案
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  // 截止到排行榜算好，各段花多久：控台收得到（查偶爾變慢用），手機收不到
  const took = consoleFrames.map((x) => /"took":(\{[^}]*\})/.exec(x)?.[1]).filter((x) => x !== undefined).map((x) => JSON.parse(x) as Record<string, number>);
  expect(took.length).toBeGreaterThan(0);
  expect(took[0]).toMatchObject({ tries: 1 });
  expect(took[0]!.total).toBe(took[0]!.late! + took[0]!.collect! + took[0]!.record! + took[0]!.standings!);
  expect(frames.some((x) => x.includes('"took"'))).toBe(false);
  // AC-UXD-06 ⑩：作答時間已過，說清楚接下來做什麼
  await expect(phones[4]!.getByText('時間到，這一題你沒有作答。請看大螢幕，等下一題。')).toBeVisible();
  const answers = await dbAdmin('select a.choice, a.correct, a.points from quiz_answers a join quiz_games g on g.id = a.game_id where g.event_id = $1 order by a.correct desc, a.points desc', [eventId]);
  expect(answers).toHaveLength(4);
  expect(answers.filter((a) => a.correct)).toHaveLength(3);
  for (const a of answers.filter((x) => x.correct)) expect(Number(a.points)).toBeGreaterThan(500);
  expect(answers.find((a) => !a.correct)!.points).toBe(0);
  await qc.getByTestId('quiz-main').click(); // 公布答案
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'reveal');
  await expect(stagePage.getByTestId('stage-quiz-right')).toContainText('15 年');
  await expect(stagePage.getByTestId('stage-quiz-right')).toContainText('3 人');
  for (const i of [0, 1, 2]) await expect(phones[i]!.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true');
  await expect(phones[3]!.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'false');
  // 審查回歸：整場都還沒作答過的人也收到「沒有作答、+0」，並看到正確答案
  await expect(phones[4]!.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'null');
  await expect(phones[4]!.getByTestId('quiz-result')).toContainText('沒有作答');
  await expect(phones[4]!.getByTestId('quiz-correct')).toContainText('正確答案是 B');
  await expect(phones[3]!.getByTestId('quiz-correct')).toContainText('正確答案是 B');
  await expect(phones[0]!.getByTestId('quiz-correct')).toHaveCount(0);
  await expect(phones[3]!.getByTestId('quiz-score')).toHaveText('0');
  // 每題結束手機看得到自己目前的名次（AC-QUZ-02）
  await expect(phones[0]!.getByTestId('attendee-quiz')).toContainText(/目前第 [1-3] 名/);
  await shot(phones[1]!, 't12-phone-result');
  await shot(stagePage, 't12-stage-reveal');

  // 排行榜：答對的 3 位上榜（名字遮起來）
  await qc.getByTestId('quiz-main').click(); // 看排行榜
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(3);
  await expect(stagePage.getByTestId('stage-quiz-board')).not.toContainText('王小明');
  await shot(stagePage, 't12-stage-board');

  // 審查回歸：問答進行中重新整理控台，按鈕照樣能用
  await consolePage.reload();
  await expect(consolePage.getByTestId('console-status')).toHaveText('已連線');
  await expect(qc.getByTestId('quiz-phase')).toHaveText('排行榜');
  await expect(qc.getByTestId('quiz-main')).toBeEnabled();

  // ---- 第 2 題：先取消預備倒數，再出一次；提前結束 ----
  await qc.getByTestId('quiz-main').click(); // 出第 2 題
  await expect(qc.getByTestId('quiz-phase')).toHaveText('預備倒數');
  await qc.getByRole('button', { name: '取消倒數' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('排行榜');
  // 審查回歸：取消倒數之後，上一題的各選項人數還在
  await expect(qc.getByTestId('quiz-dist')).toHaveCount(4);
  await expect(qc.getByTestId('quiz-dist').nth(1)).toHaveText('3 人');
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'board');
  await qc.getByTestId('quiz-main').click(); // 再出第 2 題
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'open', SLOW);
  await expect(phones[4]!.getByTestId('quiz-option')).toHaveCount(2, SLOW);
  await expect(phones[4]!.getByTestId('quiz-option').first()).toContainText('對');
  await phones[4]!.getByTestId('quiz-option').first().click(); // 沒答第 1 題的人答對（雙倍）
  // 排行榜與頒獎台人很多的情況：另外 12 位（名字很長）第 1 題都拿 1990 分，全部並列第 1
  const [ev] = await dbAdmin('select g.id as game, g.org_id from quiz_games g where g.event_id = $1', [eventId]);
  for (let i = 0; i < 12; i++) {
    const [a] = await dbAdmin('insert into attendees (org_id, event_id, short_id, name) values ($1, $2, $3, $4) returning id', [ev!.org_id, eventId, 900 + i, `很長很長的測試名字參加者第${i + 1}號`]);
    await dbAdmin(`insert into quiz_answers (game_id, org_id, event_id, idx, attendee_id, choice, time_ms, reported_ms, observed_ms, correct, points)
      values ($1, $2, $3, 0, $4, 1, 300, 300, 300, true, 1990)`, [ev!.game, ev!.org_id, eventId, a!.id]);
  }
  await expect(phones[4]!.getByTestId('quiz-chosen')).toHaveAttribute('data-state', 'ok');
  await qc.getByRole('button', { name: '提前結束本題' }).click();
  await expect(qc.getByTestId('quiz-phase')).toHaveText('已截止', SLOW);
  await qc.getByTestId('quiz-main').click(); // 公布答案
  await expect(phones[4]!.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'true');
  const before = Number(await phones[4]!.getByTestId('quiz-score').textContent());
  expect(before).toBeGreaterThan(1000); // 雙倍分數，很快就答

  // 作廢這一題：這題不計分，手機與排行榜都重算
  await qc.getByRole('button', { name: '作廢本題' }).click();
  await qc.getByRole('button', { name: '確定作廢' }).click();
  await expect(phones[4]!.getByTestId('quiz-result')).toHaveAttribute('data-ok', 'void');
  await expect(phones[4]!.getByTestId('quiz-score')).toHaveText('0');
  expect((await dbAdmin('select voided from quiz_games where event_id = $1', [eventId]))[0]!.voided).toEqual([1]);

  // 排行榜 → 頒獎台 → 結束（審查回歸：12 位並列第 1 再加 3 位，排行榜與頒獎台都分兩欄、不超出畫框、不截掉並列的人）
  await qc.getByTestId('quiz-main').click(); // 看排行榜
  await expect(stagePage.getByTestId('stage-quiz-board').locator('li')).toHaveCount(12);
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-heading, .quiz-rows li'), '排行榜超出畫框').toBe(true);
  await shot(stagePage, 't12-stage-board-many');
  await expect(qc.getByTestId('quiz-main')).toHaveText('頒獎台');
  await qc.getByTestId('quiz-main').click();
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'podium');
  // 頒獎台一個名次一個名次揭曉：這裡只有第 1 名（12 位並列）
  await expect(stagePage.getByTestId('stage-quiz-podium-wait')).toBeVisible();
  await expect(qc.getByTestId('quiz-main')).toHaveText('揭曉第 1 名');
  await qc.getByTestId('quiz-main').click();
  await expect(stagePage.getByTestId('stage-quiz-podium').locator('li')).toHaveCount(12);
  await expect(stagePage.getByTestId('stage-quiz-podium').locator('li').first()).toContainText('第 1 名');
  expect(await inFrame(stagePage, '.stage-panel.quiz, .quiz-heading, .quiz-podium li'), '頒獎台超出畫框').toBe(true);
  await shot(stagePage, 't12-stage-podium');
  await expect(qc.getByTestId('quiz-main')).toHaveText('結束問答');
  await qc.getByTestId('quiz-main').click();
  await expect(stagePage.getByTestId('stage-quiz')).toHaveAttribute('data-phase', 'ended');
  await expect.poll(async () => (await dbAdmin('select status from quiz_games where event_id = $1', [eventId]))[0]!.status, SLOW).toBe('ended');
  // 預覽已經是流程的下一項：點「問答」分頁可以再開一場
  await openTab(consolePage, 'quiz');
  await expect(qc.getByTestId('quiz-start')).toBeEnabled();

  // 手機的即時訊息從頭到尾都沒有題目文字
  for (const f of frames) {
    expect(f.includes(Q1) || f.includes(Q2), '手機收到了題目文字').toBe(false);
  }
  // 稽核紀錄：開始、作廢
  const audit = (await dbAdmin("select action from audit_log where event_id = $1 and action like 'quiz.%' order by created_at", [eventId])).map((r) => r.action);
  expect(audit).toEqual(expect.arrayContaining(['quiz.create', 'quiz.questions', 'quiz.start', 'quiz.void']));
  for (const phone of phones) await phone.context().close();
  await organizer.close();
});
