// 壓測報告的計算（T21）。分母一律用「應該成功的總數」，失敗、逾時都算進去，數字才不會因為失敗的人消失而變好看。

export const pct = (arr, p) => {
  if (arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};
export const summary = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.round(Math.max(...arr)) : null });

/**
 * 自助報到：attempts 是每個人的 { result, ms }（result 為伺服器回的結果或錯誤；ms 為回應時間，逾時或網路錯誤時為 null）。
 * 只有 result==='ok' 算成功；800 ms 內的比例以總人數為分母。dbRows 是資料庫裡報到的不同人數。
 */
export function checkinStats(attempts, dbRows) {
  const n = attempts.length;
  const results = {};
  for (const a of attempts) results[a.result] = (results[a.result] ?? 0) + 1;
  const okMs = attempts.filter((a) => a.result === 'ok' && a.ms != null).map((a) => a.ms);
  const ok = okMs.length;
  return {
    ok, failed: n - ok, successRate: n ? ok / n : 0, results, latencyMs: summary(okMs),
    within800ms: n ? okMs.filter((x) => x <= 800).length / n : 0,
    dbRows, lost: ok - dbRows,
  };
}

/**
 * 重連風暴：joined 是加入成功的手機數；deadBefore 是風暴前就已經斷掉的；results 是每支重連的 { ok, why, ms }；
 * gotPhones 是重連後收到確認廣播的不同手機數。比例都以加入成功的手機數為分母。
 */
export function stormStats({ joined, deadBefore, results, gotPhones }) {
  const back = results.filter((r) => r.ok);
  const failures = {};
  for (const r of results) if (!r.ok) failures[r.why] = (failures[r.why] ?? 0) + 1;
  return {
    phones: joined, deadBeforeStorm: deadBefore, backWithin30s: back.length, rate: joined ? back.length / joined : 0, failures,
    reconnectMs: summary(back.map((r) => r.ms)),
    broadcastAfter: { delivered: gotPhones, rate: joined ? gotPhones / joined : 0 },
  };
}

/**
 * 一個答案最後算什麼。回傳 null 表示從來沒有真的送出去（斷線到截止），算沒送出。
 * ans：{ tx: 有沒有送出過, outcome: 收到的 'ok' 或 'no:原因', restored: 重連時伺服器說這一題已經收下, last: 最後一則回覆 }
 */
export function answerKind(ans) {
  if (!ans.tx) return null;
  return ans.outcome ?? (ans.restored ? 'ok' : ans.last === 'answer.retry' ? 'retry' : 'none');
}

const add = (into, from) => { for (const [k, v] of Object.entries(from ?? {})) into[k] = (into[k] ?? 0) + v; return into; };

/** AC-SCL-01 的門檻。 */
export const AC_SCL_01 = { phones: 3000, questions: 20, joinRate: 0.995, joinSec: 60, acceptRate: 0.999, signalMs: 300, signalShare: 0.95, boardMs: 2000 };

/**
 * 真的跑一場問答（AC-SCL-01）。perQuestion 是每一題的原始紀錄（出題時就放進來，中途失敗的題也在）：
 *   { idx, phones, signalMs: 收到這題的手機各自的延遲, sent, okInTime: 第一次送出早於截止且拿到 ok 的答案數,
 *     outcomes: { ok, 'no:late', 'no:closed', retry, none }, replyMessages: { 'answer.ok': 則數, … },
 *     boardReadyMs: 截止 + 1.5 秒寬限到控台收到「截止」（排行榜已算好）, boardShowMs: 送出進排行榜的指令到舞台收到,
 *     serverCount, missing, done: 這一題整個跑完 }
 * 分母一律是「計畫題數 × 手機數」：沒跑到的題、沒收到的手機、沒送出的答案都算失敗。
 * phones 是加入成功的手機數（沒跑到的題用它算應該有幾支）。
 */
export function quizStats({ planned, phones, perQuestion }) {
  const expected = perQuestion.reduce((n, q) => n + q.phones, 0) + Math.max(0, planned - perQuestion.length) * phones;
  const signal = perQuestion.flatMap((q) => q.signalMs);
  const missed = expected - signal.length;
  const outcomes = {};
  const replyMessages = {};
  for (const q of perQuestion) { add(outcomes, q.outcomes); add(replyMessages, q.replyMessages); }
  const sent = perQuestion.reduce((n, q) => n + q.sent, 0);
  const okInTime = perQuestion.reduce((n, q) => n + (q.okInTime ?? 0), 0);
  const timed = (key) => {
    const vals = perQuestion.map((q) => q[key]).filter((x) => x != null);
    return { latencyMs: summary(vals), missing: planned - vals.length, within2s: planned ? vals.filter((x) => x <= 2000).length / planned : 0 };
  };
  // 沒收到的手機當成無限久，一起排 p95（JSON 裡是 null，表示 p95 落在沒收到的手機）
  const p95 = pct([...signal, ...Array.from({ length: Math.max(0, missed) }, () => Infinity)], 95);
  return {
    questions: perQuestion.filter((q) => q.done).length, started: perQuestion.length, planned,
    completed: perQuestion.length === planned && perQuestion.every((q) => q.done),
    signal: {
      note: '起點是控台送出出題指令，包含控台到伺服器的時間',
      expected, delivered: signal.length, missed,
      latencyMs: summary(signal), p95: Number.isFinite(p95) ? p95 : null,
      within300ms: expected ? signal.filter((x) => x <= 300).length / expected : 0,
    },
    answers: {
      expected, sent, notSent: expected - sent, ok: outcomes.ok ?? 0, okInTime,
      acceptRate: expected ? okInTime / expected : 0, acceptRateOfSent: sent ? okInTime / sent : 0, outcomes,
      replyMessages, replyNote: 'replyMessages 是回覆的則數（重送會有多則）',
    },
    board: {
      ready: { note: '截止 + 1.5 秒寬限到控台收到「截止」（排行榜已算好）', ...timed('boardReadyMs') },
      show: { note: '送出進排行榜的指令到舞台收到排行榜', ...timed('boardShowMs') },
    },
    perQuestion: perQuestion.map((q) => ({
      i: q.idx + 1, done: !!q.done, phones: q.phones, got: q.signalMs.length, signalP95: pct(q.signalMs, 95), sent: q.sent,
      ok: q.outcomes.ok ?? 0, okInTime: q.okInTime ?? 0, serverCount: q.serverCount ?? null, missing: q.missing ?? 0,
      boardReadyMs: q.boardReadyMs == null ? null : Math.round(q.boardReadyMs),
      boardShowMs: q.boardShowMs == null ? null : Math.round(q.boardShowMs),
      took: q.took ?? null,
    })),
  };
}

/**
 * 每題對帳：ok 數要等於伺服器在「截止」畫面算的作答數、也要等於資料庫 quiz_answers 的筆數；有分片沒收到答案也算錯。
 * dbByIdx：{ 題目索引: 筆數 }（null 表示沒查資料庫）。回傳錯誤說明的陣列。
 */
export function crossCheck(perQuestion, dbByIdx) {
  const out = [];
  for (const q of perQuestion) {
    if (q.serverCount === undefined) continue; // 沒跑到截止
    const ok = q.outcomes.ok ?? 0;
    const i = q.idx + 1;
    if (q.missing > 0) out.push(`第 ${i} 題有 ${q.missing} 片沒收到答案`);
    if (q.serverCount !== ok) out.push(`第 ${i} 題 ok ${ok} 與伺服器作答數 ${q.serverCount} 不符`);
    if (dbByIdx && (dbByIdx[q.idx] ?? 0) !== ok) out.push(`第 ${i} 題 ok ${ok} 與資料庫筆數 ${dbByIdx[q.idx] ?? 0} 不符`);
  }
  return out;
}

/** 重啟的跡象：控台的問答步驟或回合倒退、或同一條連線看過的 seq 在 welcome 時倒退。 */
export function restartSign(prev, cur) {
  if (!prev || !cur) return null;
  if (cur.step !== undefined && prev.step !== undefined && cur.step < prev.step) return '步驟倒退';
  if (cur.round !== undefined && prev.round !== undefined && cur.round < prev.round) return '回合倒退';
  if (cur.seq !== undefined && prev.seq !== undefined && cur.seq < prev.seq) return 'seq 倒退';
  return null;
}

export const errorCount = (errors) => Object.values(errors ?? {}).reduce((a, b) => a + b, 0);

/**
 * AC-SCL-01 判定：每一條和門檻比對。gate: false 的只是參考，不影響是否通過。
 * report 需要 n、join、quiz、errorCount、cleanedUp。
 */
export function verdict(report) {
  const A = AC_SCL_01;
  const q = report.quiz;
  const checks = [
    { name: '規模（手機數、題數）', value: `${report.n} 支、${q?.planned ?? 0} 題`, target: `≥ ${A.phones} 支、${A.questions} 題`, pass: report.n >= A.phones && (q?.planned ?? 0) >= A.questions },
    { name: '加入成功率', value: report.join?.successRate ?? 0, target: `≥ ${A.joinRate}`, pass: (report.join?.successRate ?? 0) >= A.joinRate },
    { name: '最後一支加入（秒）', value: report.join?.lastJoinSec ?? null, target: `≤ ${A.joinSec}`, pass: report.join?.lastJoinSec != null && report.join.lastJoinSec <= A.joinSec },
    { name: '跑完全部題目', value: `${q?.questions ?? 0}/${q?.planned ?? 0}${q?.ended ? '，已結束' : '，沒結束'}`, target: '全部跑完並結束', pass: !!q?.completed && !!q?.ended },
    { name: '答案接受率', value: q?.answers.acceptRate ?? 0, target: `≥ ${A.acceptRate}`, pass: (q?.answers.acceptRate ?? 0) >= A.acceptRate },
    { name: '送出的答案被接受（參考）', value: q?.answers.acceptRateOfSent ?? 0, target: `≥ ${A.acceptRate}`, pass: (q?.answers.acceptRateOfSent ?? 0) >= A.acceptRate, gate: false },
    { name: `出題訊號 ${A.signalMs} 毫秒內`, value: q?.signal.within300ms ?? 0, target: `≥ ${A.signalShare}`, pass: (q?.signal.within300ms ?? 0) >= A.signalShare },
    { name: '排行榜 2 秒內算好（每題）', value: q?.board.ready.within2s ?? 0, target: '= 1', pass: (q?.board.ready.within2s ?? 0) === 1 },
    { name: '舞台 2 秒內出現排行榜（參考）', value: q?.board.show.within2s ?? 0, target: '= 1', pass: (q?.board.show.within2s ?? 0) === 1, gate: false },
    { name: '錯誤', value: report.errorCount ?? 0, target: '= 0', pass: (report.errorCount ?? 0) === 0 },
    { name: '沒有中途中止', value: q?.aborted ?? null, target: '無', pass: !!q && !q.aborted },
    { name: '測試資料已清理', value: !!report.cleanedUp, target: 'true', pass: report.cleanedUp === true },
  ];
  return { ac: 'AC-SCL-01', pass: checks.every((c) => c.pass || c.gate === false), failed: checks.filter((c) => !c.pass && c.gate !== false).map((c) => c.name), checks };
}
