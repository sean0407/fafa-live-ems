import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// 操作手冊寫的按鈕、標題與提示都抄自畫面（docs/runbook/README.md「寫法約定」）。
// 畫面改了字、手冊沒跟上，現場的人就會照著找不存在的按鈕：這裡逐句對。不需要資料庫。

const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

/** 給主辦與現場看的手冊。production.md 講的是指令，不是畫面 */
const BOOKS = ['quick-start', 'before-event', 'event-night', 'offline', 'incident', 'data-deletion'];

/** 引號裡不是畫面文字的：手冊自己的章節名、要問場地的話、檔名格式 */
const NOT_SCREEN = new Set([
  '請場地放行的網域名稱', '在哪個畫面、按哪個鈕', '活動後清單', '用備份檔匯入', '清除報到站資料', '傳入的 webhook', '問答成績-名稱.csv',
]);

const squash = (s: string) => s.replace(/\s+/g, '');

/** 畫面與伺服器訊息的原始碼：註解不算（舊名稱常留在註解裡），標籤拿掉（一句話中間常夾 <strong>） */
function screens(): string {
  let all = '';
  for (const dir of ['apps/web/src', 'apps/live/src', 'apps/attendee/src', 'apps/api/src', 'packages/core/src', 'packages/ui/src', 'packages/protocol/src']) {
    for (const f of readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' })) {
      // 官網的操作指南也是手冊，不能拿來證明手冊
      if (/\.tsx?$/.test(f) && !/site\/(guide|articles)\.ts$|^planner\.ts$/.test(f)) all += `${read(`${dir}/${f}`)}\n`;
    }
  }
  const code = all
    // accept="video/*" 裡的 /* 不是註解
    .replace(/(?<!\w)\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  return squash(code) + squash(code.replace(/<[^<>{}\n]*>/g, ''));
}

/** 最外層的「…」 */
function quotes(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const open: number[] = [];
    [...line].forEach((c, i, chars) => {
      if (c === '「') open.push(i);
      else if (c === '」' && open.length > 0) {
        const from = open.pop()!;
        if (open.length === 0) out.push(chars.slice(from + 1, i).join(''));
      }
    });
  }
  return out;
}

/** 會變的部分（人數 N、日期 X、時間、…）拿掉，剩下的每一段都要在畫面上 */
const pieces = (q: string) => q.split(/…+|(?<![A-Za-z])[NX]+(?![A-Za-z])|\d+|時間|[／%（）「」。，：]|\*\*/).map(squash).filter((p) => p.length >= 2);

describe('操作手冊和畫面一致', () => {
  const hay = screens();
  const missing = (text: string) => quotes(text).filter((q) => !NOT_SCREEN.has(q) && pieces(q).some((p) => !hay.includes(p)));

  it.each(BOOKS)('%s：「」裡的字畫面上都有', (name) => {
    const text = read(`docs/runbook/${name}.md`);
    expect(quotes(text).length).toBeGreaterThan(10);
    expect(missing(text)).toEqual([]);
  });

  it('抓得到改掉的名稱：舊的「舞台場景」、舊的選項、少了字的按鈕', () => {
    expect(missing('控台的「舞台場景」按「待機」；選「不顯示姓名（只顯示人數）」；按「確定開放報到吧」')).toEqual(['舞台場景', '不顯示姓名（只顯示人數）', '確定開放報到吧']);
  });

  it('控台的四個階段、「準備」的項目、活動資料，快速上手與活動前手冊都有寫', () => {
    const prep = [.../PREP:[^=]*= \[(.*)\];/.exec(read('apps/live/src/Setup.tsx'))![1]!.matchAll(/, '([^']+)'\]/g)].map((m) => m[1]!);
    const phases = [...read('apps/live/src/PhaseBar.tsx').matchAll(/\{ name: '([^']+)', on: /g)].map((m) => m[1]!);
    expect(prep).toHaveLength(4);
    expect(phases).toHaveLength(4);
    for (const book of ['quick-start', 'before-event']) for (const t of [...prep, ...phases, '活動資料']) expect(read(`docs/runbook/${book}.md`), `${book} ${t}`).toContain(`「${t}」`);
  });

  it('舊的兩頁做法還能切回去：活動前手冊對照得到舊選單的每一格', () => {
    const tabs = /EVENT_TABS[^{]*\{([^}]*)\}/.exec(read('apps/web/src/EventHub.tsx'))![1]!.match(/'([^']+)'/g)!.map((t) => t.slice(1, -1));
    expect(tabs).toHaveLength(5);
    for (const t of tabs) expect(read('docs/runbook/before-event.md'), t).toContain(`「${t}」`);
  });
});
