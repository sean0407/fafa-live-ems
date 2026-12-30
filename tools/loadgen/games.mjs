/**
 * 團康遊戲與照片牆的壓測（AC-GAM-12）：run.mjs 的 --games 用。
 * 全部已加入的手機一起玩每一個手機遊戲，再各傳一張照片；結果和這裡自己算的一份逐項對，對不上就算錯誤。
 *
 * 判定：每一輪的訊號送達率、答案收到率 = 100%，伺服器的人數、名次、賓果、最快搶答和手機自己算的一致；
 * 照片每一張都在 3 秒內送到大螢幕（AC-GAM-14）。
 */
import { randomBytes } from 'node:crypto';
import { summary } from './stats.mjs';

export const GAMES = ['rps', 'number', 'shake', 'bingo', 'song', 'photos'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
export const TABLE_SIZE = 10;
const SHAKES_PER_SECOND = 5;
const PHOTO_BYTES = 60_000;

/** 十二條線（這裡自己寫一份，不用產品的，才對得出錯） */
const LINES = [
  ...[0, 1, 2, 3, 4].map((r) => [0, 1, 2, 3, 4].map((c) => r * 5 + c)),
  ...[0, 1, 2, 3, 4].map((c) => [0, 1, 2, 3, 4].map((r) => r * 5 + c)),
  [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
];
export const linesOf = (card, called) => LINES.filter((l) => l.every((i) => card[i] === 0 || called.includes(card[i]))).length;
/** 出 mine、系統出 sys 有沒有留下（0 剪刀 1 石頭 2 布；平手也坐下） */
export const stays = (kind, mine, sys) => (mine === undefined ? false : kind === 'rps' ? (mine === 1 && sys === 0) || (mine === 2 && sys === 1) || (mine === 0 && sys === 2) : mine === sys);

/** 一張合格的 640×480 JPEG（不是真的圖，格式檢查會過）：每一張內容都不同 */
export function fakeJpeg(bytes = PHOTO_BYTES) {
  const body = randomBytes(bytes);
  for (let i = 0; i < body.length; i++) if (body[i] === 0xff) body[i] = 0x7f;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 480 >> 8, 480 & 255, 640 >> 8, 640 & 255, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]),
    body, Buffer.from([0xff, 0xd9]),
  ]);
}

/**
 * ctx：{ http, eventId, headers（控台憑證）, phones（已加入的手機）, consoleWatch, stage: { send, onPhotos }, addErr }
 * phone：run.mjs 的手機物件，多了 party（目前的遊戲畫面）、onParty、onReply。
 */
export async function runGames(kinds, ctx) {
  const out = {};
  for (const kind of kinds) {
    try { out[kind] = kind === 'photos' ? await photos(ctx) : await play(kind, ctx); } catch (e) {
      ctx.addErr(`遊戲中止 ${kind}：${String(e?.message ?? e).slice(0, 100)}`);
      out[kind] = { aborted: String(e?.message ?? e).slice(0, 100) };
      await ctx.endGame?.().catch(() => {});
    }
    await sleep(1500);
  }
  return out;
}

async function play(kind, ctx) {
  const { phones, addErr, watch } = ctx;
  const post = async (path, body) => {
    const res = await fetch(`${ctx.http}/api/live/${ctx.eventId}/party/${path}`, { method: 'POST', headers: ctx.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${path} ${body.cmd ?? ''} http ${res.status} ${j.code ?? ''}`);
    return j;
  };
  const songs = kind === 'song' ? ctx.songs : [];
  const options = { rps: { limit: 10 }, number: { limit: 10 }, shake: { limit: 15 }, bingo: { lines: 1, keep: 10 }, song: { limit: 20, songs, licensed: true } }[kind];
  const { game } = await post('start', { kind, request: crypto.randomUUID(), epoch: 1, options });
  const has = (pred) => (v) => v?.game === game && pred(v);
  let view = await watch(has((v) => v.phase === 'lobby'), 10_000);
  if (!view) throw new Error('控台沒收到大廳');
  const command = async (cmd) => { view = (await post('command', { game, cmd, step: view.step, epoch: 1 })).view; return view; };
  const until = async (pred, ms, what) => { const v = await watch(has(pred), ms); if (!v) throw new Error(`等不到${what}`); view = v; return v; };
  ctx.endGame = async () => { if (view.phase !== 'ended') await post('command', { game, cmd: 'end', step: view.step, epoch: 1 }); };
  const signal = [], replies = [], rounds = [];
  let missed = 0;
  /** 每一支手機都看到某個畫面；回傳各花多久 */
  const everyPhone = async (pred, ms, what) => {
    const t0 = now(), got = await Promise.all(phones.map((p) => p.waitParty(has(pred), ms).then((v) => (v ? now() - t0 : null))));
    const lost = got.filter((x) => x === null).length;
    if (lost) { missed += lost; addErr(`${kind}：${what}沒送到`, lost); }
    signal.push(...got.filter((x) => x !== null));
  };
  let alive = new Set(phones), calls = 0;
  const picks = new Map(), shaken = new Map();
  for (let guard = 0; guard < 90 && view.phase !== 'ended'; guard++) {
    if (kind === 'bingo') {
      if (view.phase === 'final') { await command('next'); continue; }
      const done = view.phase === 'reveal' && (view.won ?? 0) >= options.keep;
      const seen = everyPhone((v) => (done ? v.phase === 'final' || v.phase === 'ended' : (v.called?.length ?? 0) > calls), 5000, `第 ${calls + 1} 個號碼`);
      await command('next');
      await seen;
      if (done) continue;
      calls = view.called.length;
      const cards = phones.map((p) => p.party?.card), bad = cards.filter((c) => c?.length !== 25).length;
      if (bad) addErr('bingo：手機沒有卡', bad);
      if (new Set(cards.map(String)).size !== phones.length) addErr('bingo：有兩支手機的卡一樣');
      const won = cards.filter((c) => c && linesOf(c, view.called) >= 1).length;
      if (new Set(view.called).size !== view.called.length) addErr('bingo：號碼重複');
      if (won !== view.won) addErr(`bingo：開 ${calls} 個後伺服器 ${view.won} 人、手機算 ${won} 人`);
      rounds.push({ calls, won });
      await sleep(400);
      continue;
    }
    if (view.phase === 'lobby' || (view.phase === 'reveal' && kind !== 'shake')) {
      const last = kind !== 'song' && view.phase === 'reveal' && !view.void && view.left <= 1;
      if (last || (kind === 'song' && view.phase === 'reveal' && view.no >= songs.length)) {
        const seen = everyPhone((v) => v.phase === 'final', 5000, '贏家');
        await command('next'); await seen; continue;
      }
      const before = view.round;
      const opened = everyPhone((v) => v.phase === 'open' && v.round > before, 15_000, '開始');
      await command('next');
      const open = await until((v) => v.phase === 'open' && v.round > before, 15_000, '開始作答');
      await opened;
      const rec = { round: open.round, sent: 0, ok: 0 };
      rounds.push(rec);
      picks.clear(); shaken.clear();
      const at = (p, ms) => Math.max(0, open.at + ms - (Date.now() + (p.offset ?? 0)));
      if (kind === 'song') {
        rec.buzz = await buzz(phones, open, at);
        const held = await until((v) => v.phase === 'closed' && v.round >= open.round, 8000, '有人搶到');
        const first = Math.min(...rec.buzz);
        // 手機說的時間和伺服器收到的時間差太多時會被往後修；同一毫秒內算同時
        rec.who = held.song?.who?.ms ?? null; rec.first = first;
        if (rec.who === null) addErr('song：沒有人搶到'); else if (Math.abs(rec.who - first) > 1) addErr(`song：搶到的是 ${rec.who} 毫秒，手機最快 ${first} 毫秒`);
        await command('right');
        continue;
      }
      if (kind === 'shake') {
        const end = open.end;
        await Promise.all(phones.map(async (p) => {
          await sleep(at(p, Math.random() * 900));
          let n = 0;
          while (Date.now() + (p.offset ?? 0) < end - 300) { n += SHAKES_PER_SECOND; p.say({ t: 'shake', q: open.round, n }); rec.sent += 1; await sleep(1000); }
          // 時間到之後手機還會再送同一個數字
          for (let i = 0; i < 2; i++) { p.say({ t: 'shake', q: open.round, n }); await sleep(500); }
          shaken.set(p, n);
        }));
        await until((v) => v.phase === 'closed', 15_000, '截止');
        continue;
      }
      await Promise.all([...alive].map(async (p) => {
        const span = Math.max(500, open.end - open.at - 2500), choice = Math.floor(Math.random() * open.n), t0 = Math.random() * span;
        await sleep(at(p, 300 + t0));
        const id = crypto.randomUUID(), sentAt = now();
        rec.sent += 1;
        let ok = null;
        for (let i = 0; i < 4 && ok === null; i++) { const wait = p.waitReply(id, 2000); p.say({ t: 'answer', q: open.round, c: choice, id }); ok = await wait; if (ok === 'answer.retry') ok = null; }
        if (ok === 'answer.ok') { rec.ok += 1; replies.push(now() - sentAt); picks.set(p, choice); } else addErr(`${kind}：答案沒收到 ${ok ?? '沒有回覆'}`);
      }));
      const closed = await until((v) => v.phase === 'closed', 25_000, '截止');
      if (closed.missing) addErr(`${kind}：有 ${closed.missing} 片沒收到答案`);
      if (closed.count !== rec.ok) addErr(`${kind}：伺服器 ${closed.count} 人、手機 ${rec.ok} 人`);
      const shown = everyPhone((v) => v.phase === 'reveal' && v.round === open.round, 5000, '公布');
      const r = await command('next');
      await shown;
      const next = new Set([...alive].filter((p) => stays(kind, picks.get(p), r.sys)));
      rec.left = r.left; rec.void = !!r.void;
      if (r.void !== undefined && r.void !== (next.size === 0)) addErr(`${kind}：這一輪算不算和手機不同`);
      if (!r.void) {
        if (next.size !== r.left) addErr(`${kind}：伺服器留下 ${r.left} 人、手機算 ${next.size} 人`);
        const wrong = phones.filter((p) => (p.party?.in === true) !== next.has(p)).length;
        if (wrong) addErr(`${kind}：手機顯示的留下與否不對`, wrong);
        alive = next;
      }
      continue;
    }
    if (view.phase === 'closed' && kind === 'shake') {
      const seen = everyPhone((v) => v.phase === 'final', 5000, '名次');
      const f = await command('next');
      await seen;
      const tables = new Map();
      for (const [p, n] of shaken) { const t = ctx.tableOf(p); tables.set(t, (tables.get(t) ?? 0) + n); }
      const server = (f.rows ?? []).reduce((a, r) => a + r[1], 0), mine = [...tables.values()].reduce((a, b) => a + b, 0);
      const top = (f.rows ?? []).map((r) => r[1]), want = [...tables.values()].sort((a, b) => b - a);
      Object.assign(rounds.at(-1), { tables: f.rows?.length ?? 0, server, phones: mine });
      if (f.missing) addErr(`shake：有 ${f.missing} 片沒收到`);
      if (JSON.stringify(top) !== JSON.stringify(want)) addErr(`shake：各桌加總不同（伺服器 ${server}、手機 ${mine}）`);
      continue;
    }
    if (view.phase === 'final') { await command('next'); continue; }
    throw new Error(`走不下去：${view.phase}`);
  }
  if (view.phase !== 'ended') throw new Error('沒有走到結束');
  return { rounds: rounds.length, signalMs: summary(signal), missed, ...(replies.length ? { replyMs: summary(replies) } : {}), perRound: rounds.slice(-30) };
}

/** 全部手機在開始後 1～2.5 秒之間搶答；沒收到「停」之前每秒再送一次 */
async function buzz(phones, open, at) {
  return Promise.all(phones.map(async (p) => {
    const ms = 1000 + Math.floor(Math.random() * 1500);
    await sleep(at(p, ms));
    const said = Math.max(0, Math.round(Date.now() + (p.offset ?? 0) - open.at));
    // 已經停下來才按的不算
    if (p.party?.phase !== 'open') return Infinity;
    p.say({ t: 'buzz', q: open.round, ms: said });
    return said;
  }));
}

async function photos(ctx) {
  const { phones, addErr } = ctx;
  const live = (path, body) => fetch(`${ctx.http}/api/live/${ctx.eventId}/photos/${path}`, { method: 'POST', headers: ctx.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const set = await live('set', { epoch: 1, setup: { shape: 'heart', words: '', per: 3, review: false, open: true } });
  if (!set.ok) throw new Error(`photos/set http ${set.status} ${(await set.text()).slice(0, 80)}`);
  const told = await Promise.all(phones.map((p) => p.waitPhoto(3, 5000)));
  if (told.includes(false)) addErr('照片牆：手機不知道開始收照片', told.filter((x) => !x).length);
  const seenAt = new Map();
  ctx.onPhotos((v) => { const t = now(); for (const [id] of v?.list ?? []) if (!seenAt.has(id)) seenAt.set(id, t); });
  const sent = [], fails = {};
  const list = phones.slice(0, 500), span = (list.length / 15) * 1000; // 每秒 15 張
  await Promise.all(list.map(async (p, i) => {
    await sleep((span * i) / list.length);
    const t0 = now();
    try {
      const res = await fetch(`${ctx.http}/api/a/photos`, { method: 'PUT', headers: { authorization: `Room ${p.s.token}`, 'content-type': 'image/jpeg' }, body: fakeJpeg(), signal: AbortSignal.timeout(20_000) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { const k = `http ${res.status} ${j.code ?? ''}`; fails[k] = (fails[k] ?? 0) + 1; return; }
      sent.push({ id: j.photos[0].id, t0, done: now() });
    } catch (e) { const k = String(e.message).slice(0, 40); fails[k] = (fails[k] ?? 0) + 1; }
  }));
  for (const [k, n] of Object.entries(fails)) addErr(`照片：${k}`, n);
  for (let i = 0; i < 40 && sent.some((x) => !seenAt.has(x.id)); i++) await sleep(500);
  const wall = sent.map((x) => (seenAt.has(x.id) ? Math.max(0, seenAt.get(x.id) - x.done) : null)), lost = wall.filter((x) => x === null).length;
  if (lost) addErr('照片：沒有出現在大螢幕', lost);
  const late = wall.filter((x) => x !== null && x > 3000).length;
  if (late) addErr('照片：超過 3 秒才到大螢幕', late);
  // 拿掉一張：3 秒內從大螢幕消失
  let goneMs = null;
  if (sent.length) {
    const id = sent[0].id, t0 = now();
    const gone = new Promise((r) => { ctx.onPhotos((v) => { if (!(v?.list ?? []).some(([x]) => x === id)) r(now() - t0); }); setTimeout(() => r(null), 5000); });
    const off = await live('act', { act: 'off', ids: [id] });
    if (!off.ok) addErr(`照片：拿掉失敗 http ${off.status}`);
    goneMs = await gone;
    if (goneMs === null || goneMs > 3000) addErr('照片：拿掉後 3 秒內沒消失');
  }
  return { sent: sent.length, failed: fails, uploadMs: summary(sent.map((x) => x.done - x.t0)), wallMs: summary(wall.filter((x) => x !== null)), goneMs: goneMs && Math.round(goneMs) };
}
