import { describe, expect, it } from 'vitest';
// @ts-expect-error 純 JS 模組
import { answerKind, checkinStats, crossCheck, errorCount, quizStats, restartSign, stormStats, verdict } from '../../tools/loadgen/stats.mjs';

describe('壓測報告的分母（T21 審查）', () => {
  it('報到失敗、逾時、重複都不算成功，800 ms 內的比例以總人數為分母', () => {
    const attempts = [
      ...Array.from({ length: 80 }, () => ({ result: 'ok', ms: 300 })),
      ...Array.from({ length: 10 }, () => ({ result: 'http 429', ms: 50 })),
      ...Array.from({ length: 5 }, () => ({ result: '逾時 10 秒', ms: null })),
      ...Array.from({ length: 5 }, () => ({ result: 'duplicate', ms: 100 })),
    ];
    const s = checkinStats(attempts, 80);
    expect(s.ok).toBe(80);
    expect(s.failed).toBe(20);
    expect(s.within800ms).toBe(0.8); // 舊算法只看成功的回應，會是 1
    expect(s.latencyMs.n).toBe(80); // 重複、被擋的快速回應不算進延遲
    expect(s.lost).toBe(0);
  });

  it('重連風暴以加入成功的手機為分母，風暴前就斷掉、連不回來的算失敗', () => {
    const results = [
      ...Array.from({ length: 95 }, () => ({ ok: true, ms: 1500 })),
      ...Array.from({ length: 5 }, () => ({ ok: false, why: 'welcome timeout', ms: 30000 })),
    ];
    const s = stormStats({ joined: 100, deadBefore: 5, results, gotPhones: 95 });
    expect(s.rate).toBe(0.95);
    expect(s.deadBeforeStorm).toBe(5);
    expect(s.failures).toEqual({ 'welcome timeout': 5 });
    expect(s.broadcastAfter.rate).toBe(0.95); // 舊算法以「回來的」為分母，會是 1
  });

});

type Rec = Record<string, unknown>;
const rec = (idx: number, over: Rec = {}) => ({
  idx, phones: 100,
  signalMs: [...Array.from({ length: 90 }, () => 100), ...Array.from({ length: 8 }, () => 400)], // 2 支沒收到
  sent: 98, okInTime: 97, outcomes: { ok: 97, 'no:late': 1 }, replyMessages: { 'answer.ok': 97, 'answer.no': 1, 'answer.retry': 2 },
  boardReadyMs: 800, boardShowMs: 850, serverCount: 97, missing: 0, done: true, ...over,
});

describe('問答報告（AC-SCL-01 審查）', () => {
  it('中途失敗的題留在統計裡；分母是計畫題數 × 手機數，沒跑到的題算全部失敗', () => {
    // 計畫 3 題：第 1 題跑完、第 2 題出題後中止（只有 50 支收到、沒有答案）、第 3 題沒跑到
    const s = quizStats({ planned: 3, phones: 100, perQuestion: [rec(0), rec(1, { signalMs: Array(50).fill(100), sent: 0, okInTime: 0, outcomes: {}, replyMessages: {}, boardReadyMs: null, boardShowMs: null, serverCount: undefined, done: false })] });
    expect(s.questions).toBe(1);
    expect(s.started).toBe(2);
    expect(s.completed).toBe(false);
    expect(s.signal.expected).toBe(300); // 舊算法只算跑過的題：100
    expect(s.signal.missed).toBe(152);
    expect(s.signal.within300ms).toBe(140 / 300);
    expect(s.answers.expected).toBe(300);
    expect(s.answers.acceptRate).toBe(97 / 300);
    expect(s.board.ready.within2s).toBe(1 / 3);
    expect(s.board.ready.missing).toBe(2);
    expect(s.perQuestion[1]).toMatchObject({ i: 2, done: false, got: 50 });
  });

  it('接受率以應作答的手機數為分母，分子只算第一次送出早於截止的 ok', () => {
    const s = quizStats({ planned: 1, phones: 100, perQuestion: [rec(0, { okInTime: 95 })] });
    expect(s.answers.acceptRate).toBe(0.95); // 舊算法 ok ÷ 送出數 = 97 / 98
    expect(s.answers.acceptRateOfSent).toBe(95 / 98); // 只供參考，不拿來判定
    expect(s.answers.ok).toBe(97);
    expect(s.answers.sent).toBe(98);
    expect(s.answers.notSent).toBe(2);
    expect(s.answers.replyMessages).toEqual({ 'answer.ok': 97, 'answer.no': 1, 'answer.retry': 2 });
  });

  it('出題訊號的 p95 把沒收到的手機當成無限久', () => {
    // 100 支只有 90 支收到（都很快）：p95 落在沒收到的手機
    const s = quizStats({ planned: 1, phones: 100, perQuestion: [rec(0, { signalMs: Array(90).fill(50) })] });
    expect(s.signal.p95).toBeNull(); // 舊算法只看收到的：50
    const t = quizStats({ planned: 1, phones: 100, perQuestion: [rec(0, { signalMs: Array(100).fill(50) })] });
    expect(t.signal.p95).toBe(50);
  });

  it('排行榜量兩個時間：算好（判定用）與舞台出現，各自以計畫題數為分母', () => {
    const s = quizStats({ planned: 2, phones: 100, perQuestion: [rec(0, { boardReadyMs: 2500, boardShowMs: 300 }), rec(1, { boardReadyMs: 900, boardShowMs: null })] });
    expect(s.board.ready.within2s).toBe(0.5);
    expect(s.board.show.within2s).toBe(0.5);
    expect(s.board.show.missing).toBe(1);
    expect(s.perQuestion[0]).toMatchObject({ boardReadyMs: 2500, boardShowMs: 300 });
    // 伺服器量的各段時間照樣寫進報告；舊版伺服器沒有就是 null
    const took = { late: 3, collect: 90, slowest: 80, tries: 1, record: 400, standings: 300, total: 793 };
    expect(quizStats({ planned: 1, phones: 100, perQuestion: [rec(0, { took })] }).perQuestion[0].took).toEqual(took);
    expect(s.perQuestion[0].took).toBeNull();
  });

  it('沒有送出任何答案時接受率是 0，不是 NaN', () => {
    const s = quizStats({ planned: 1, phones: 10, perQuestion: [rec(0, { phones: 10, signalMs: [], sent: 0, okInTime: 0, outcomes: {}, replyMessages: {} })] });
    expect(s.answers.acceptRate).toBe(0);
    expect(s.signal.within300ms).toBe(0);
    expect(s.signal.latencyMs.p95).toBeNull();
  });

  it('對帳：ok 數要等於伺服器作答數與資料庫筆數；有分片沒收到答案算錯', () => {
    expect(crossCheck([rec(0)], { 0: 97 })).toEqual([]);
    expect(crossCheck([rec(0, { serverCount: 96 })], { 0: 97 })).toEqual(['第 1 題 ok 97 與伺服器作答數 96 不符']);
    expect(crossCheck([rec(0)], {})).toEqual(['第 1 題 ok 97 與資料庫筆數 0 不符']);
    expect(crossCheck([rec(0, { missing: 1 })], { 0: 97 })).toEqual(['第 1 題有 1 片沒收到答案']);
    expect(crossCheck([rec(0, { serverCount: undefined, done: false })], {})).toEqual([]); // 沒跑到截止的題不對帳
  });

  it('重啟跡象：步驟、回合或 seq 倒退', () => {
    expect(restartSign({ step: 5, round: 2 }, { step: 6, round: 2 })).toBeNull();
    expect(restartSign({ step: 5, round: 2 }, { step: 3, round: 2 })).toBe('步驟倒退');
    expect(restartSign({ step: 5, round: 2 }, { step: 6, round: 1 })).toBe('回合倒退');
    expect(restartSign({ seq: 40 }, { seq: 12 })).toBe('seq 倒退');
    expect(restartSign({ seq: undefined }, { seq: 12 })).toBeNull(); // 第一次連上
  });

  it('判定：每一條和門檻比對，任何一條沒過、中止或清理失敗都不通過', () => {
    const q = quizStats({ planned: 20, phones: 3000, perQuestion: Array.from({ length: 20 }, (_, i) => rec(i, { phones: 3000, signalMs: Array(3000).fill(100), sent: 3000, okInTime: 3000, outcomes: { ok: 3000 }, serverCount: 3000 })) });
    const good = { n: 3000, join: { successRate: 1, lastJoinSec: 58 }, quiz: { ...q, ended: true }, errorCount: 0, cleanedUp: true };
    expect(verdict(good).pass).toBe(true);
    expect(verdict({ ...good, join: { successRate: 1, lastJoinSec: 61 } }).failed).toEqual(['最後一支加入（秒）']);
    expect(verdict({ ...good, join: { successRate: 0.99, lastJoinSec: 58 } }).failed).toEqual(['加入成功率']);
    expect(verdict({ ...good, errorCount: 1 }).failed).toEqual(['錯誤']);
    expect(verdict({ ...good, cleanedUp: false }).failed).toEqual(['測試資料已清理']);
    expect(verdict({ ...good, quiz: { ...good.quiz, aborted: '第 3 題沒有截止' } }).pass).toBe(false);
    expect(verdict({ ...good, n: 20 }).failed).toEqual(['規模（手機數、題數）']);
    expect(verdict({ ...good, quiz: undefined }).pass).toBe(false);
    // 送出的全部被接受，但有手機斷線沒送出：照樣沒過（參考值不能取代判定）
    const cut = { ...good, quiz: { ...good.quiz, answers: { ...good.quiz.answers, acceptRate: 0.98, acceptRateOfSent: 1 } } };
    expect(verdict(cut).failed).toEqual(['答案接受率']);
    // 舞台出現排行榜只是參考
    const slowStage = { ...good, quiz: { ...good.quiz, board: { ...good.quiz.board, show: { ...good.quiz.board.show, within2s: 0.9 } } } };
    expect(verdict(slowStage).pass).toBe(true);
  });

  it('錯誤合併成一個總數', () => {
    expect(errorCount({ '加入 session 500': 2, '舞台連不上：逾時': 1 })).toBe(3);
    expect(errorCount({})).toBe(0);
  });
});

describe('答案的分類（斷線與重連）', () => {
  const ans = (over: Rec = {}) => ({ tx: true, outcome: null, restored: false, last: null, ...over });
  it('斷線到截止都沒送出去：不算送出，就算伺服器說收下了也不算', () => {
    expect(answerKind(ans({ tx: false }))).toBeNull();
    expect(answerKind(ans({ tx: false, restored: true }))).toBeNull();
  });
  it('送出後斷線、沒等到回覆，重連時伺服器說已收下：算 ok；沒說就是沒有結果', () => {
    expect(answerKind(ans({ restored: true }))).toBe('ok');
    expect(answerKind(ans())).toBe('none');
    expect(answerKind(ans({ last: 'answer.retry' }))).toBe('retry');
  });
  it('收到明確的回覆就以回覆為準', () => {
    expect(answerKind(ans({ outcome: 'ok' }))).toBe('ok');
    expect(answerKind(ans({ outcome: 'no:late', restored: true }))).toBe('no:late');
  });
});

describe('本機目標的 SQL（--target local）', () => {
  it('多列的查詢結果讀得回來（json_agg 在多列之間換行，只讀最後一行會壞掉）', async () => {
    // @ts-expect-error 純 JS 模組
    const { wrapQuery, parseOutput } = await import('../../tools/loadgen/local-sql.mjs');
    const w = wrapQuery('select idx, count(*)::int as n from quiz_answers group by idx;');
    expect(w.returnsRows).toBe(true);
    expect(w.sql).toContain('jsonb_agg');
    // psql 對 json_agg 的輸出長這樣（多列換行）；改用 jsonb_agg 之後是一行
    expect(parseOutput('[{"idx": 0, "n": 20}, {"idx": 1, "n": 20}]\n')).toEqual([{ idx: 0, n: 20 }, { idx: 1, n: 20 }]);
    expect(wrapQuery("update events set x = 1 where id = 'a'").returnsRows).toBe(false);
    expect(wrapQuery("insert into orgs (name) values ('x') returning id").returnsRows).toBe(true);
  });
});
