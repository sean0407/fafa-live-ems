/**
 * 問答匯出（AC-QUZ-07、08）：完整名次與每題明細，排名用 packages/core 的算法（和舞台上看到的一致）。
 * 個人模式：每人一列，總分、答對題數、答對題目的作答秒數合計，與每題選了什麼、得幾分。作廢的題目標「作廢」、不計分的標「不計分」，都不算進總分、答對題數與秒數。
 * 舞台模式：每隊一列，總分、手動加減分，與每題得分。
 */
import { OPTION_LETTERS, rankStandings, rankTeams, teamTotals, type TeamFlow } from '@fafa/core';

export interface ExportQuestion { text: string; options: string[]; answer: number; points?: string }
export interface ExportAnswer { i: number; c: number; ok: boolean; p: number; t: number }
export interface ExportRow { a: string; name: string | null; employeeNo: string | null; department: string | null; table: string | null; answers: ExportAnswer[] }
export interface ExportData {
  name: string;
  mode: 'solo' | 'stage';
  questions: ExportQuestion[];
  voided: number[];
  teams: string[] | null;
  teamState: Pick<TeamFlow, 'points' | 'correct' | 'adjust'> | null;
  rows: ExportRow[];
}

const letter = (c: number) => OPTION_LETTERS[c] ?? '';

export function quizExportTable(d: ExportData): { header: string[]; rows: (string | number)[][] } {
  const n = d.questions.length;
  const qHead = (i: number) => `第 ${i + 1} 題`;
  if (d.mode === 'stage') {
    const teams = d.teams ?? [];
    const st = d.teamState ?? { points: Array(n).fill(null), correct: Array(n).fill(null), adjust: teams.map(() => 0) };
    const flow = { teams, points: st.points, adjust: st.adjust };
    const totals = teamTotals(flow);
    const header = ['名次', '隊伍', '總分', '加減分', ...d.questions.map((_, i) => `${qHead(i)}得分`)];
    const rows = rankTeams(flow).map((t) => [
      t.r, t.name, totals[t.i]!, st.adjust[t.i] ?? 0,
      ...d.questions.map((_, i) => (st.points[i] ? st.points[i]![t.i] ?? 0 : '')),
    ]);
    return { header, rows };
  }
  const voided = new Set(d.voided);
  // 不計分的題目也不影響名次：和排行榜、頒獎名單（資料庫的 app.quiz_standings）一樣
  const unscored = new Set(d.questions.flatMap((q, i) => (q.points === 'none' ? [i] : [])));
  const standings = d.rows.map((r) => {
    const valid = r.answers.filter((x) => !voided.has(x.i) && !unscored.has(x.i));
    return {
      ...r,
      s: valid.reduce((s, x) => s + x.p, 0),
      c: valid.filter((x) => x.ok).length,
      t: valid.filter((x) => x.ok).reduce((s, x) => s + x.t, 0),
    };
  });
  const header = [
    '名次', '姓名', '員工編號', '部門', '桌次', '總分', '答對題數', '答對題目的作答秒數合計',
    ...d.questions.flatMap((q, i) => [`${qHead(i)}選擇（正解 ${letter(q.answer)}）`, `${qHead(i)}得分`]),
  ];
  const rows = rankStandings(standings).map((r) => {
    const by = new Map(r.answers.map((x) => [x.i, x]));
    return [
      r.r, r.name ?? '（已從名單刪除）', r.employeeNo ?? '', r.department ?? '', r.table ?? '', r.s, r.c, Math.round(r.t / 100) / 10,
      ...d.questions.flatMap((_, i) => {
        const x = by.get(i);
        if (voided.has(i)) return [x ? letter(x.c) : '', '作廢'];
        if (unscored.has(i)) return [x ? letter(x.c) : '', '不計分'];
        return x ? [letter(x.c), x.p] : ['', 0];
      }),
    ];
  });
  return { header, rows };
}
