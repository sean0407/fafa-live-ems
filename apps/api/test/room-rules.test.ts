import { describe, expect, it } from 'vitest';
import { nextDraw, type DrawView } from '@fafa/protocol';
import { stampDraw, drawFor, canReceive, helloOverdue, HELLO_TIMEOUT_MS, isHolder, nextControl, hostTokenComplete, hostsToClose, PAIR_UNVERIFIED_MS, revokeKey, isRevokedToken } from '../src/room-rules';

describe('房間連線規則', () => {
  it('憑證到期的連線收不到廣播', () => {
    expect(canReceive({ role: 'attendee', exp: 100, openedAt: 0 }, 99)).toBe(true);
    expect(canReceive({ role: 'attendee', exp: 100, openedAt: 0 }, 100)).toBe(false);
    expect(canReceive({ role: null, openedAt: 0 }, 0)).toBe(false);
  });

  it('連上後 10 秒內沒送出 hello 就算逾時', () => {
    expect(helloOverdue({ role: null, openedAt: 1000 }, 1000 + HELLO_TIMEOUT_MS - 1)).toBe(false);
    expect(helloOverdue({ role: null, openedAt: 1000 }, 1000 + HELLO_TIMEOUT_MS)).toBe(true);
    expect(helloOverdue({ role: 'stage', exp: 9e9, openedAt: 0 }, 1e12)).toBe(false);
  });
});

describe('每條連線的訊息頻率', () => {
  it('一秒內第 6 則被拒，下一秒重新計算', async () => {
    const { allowMessage } = await import('../src/room-rules.js');
    const w = { start: 0, count: 0 };
    for (let i = 0; i < 5; i++) expect(allowMessage(w, 100 + i)).toBe(true);
    expect(allowMessage(w, 900)).toBe(false);
    expect(allowMessage(w, 1100)).toBe(true);
  });
});

describe('被移除成員的憑證', () => {
  const removedAt = 1_800_000_000;
  const revoked = { 'user-1': removedAt };
  it('移除前（含當下）簽發的憑證不能用', async () => {
    const { isRevokedToken } = await import('../src/room-rules.js');
    expect(isRevokedToken(revoked, 'user-1', removedAt - 30)).toBe(true);
    expect(isRevokedToken(revoked, 'user-1', removedAt)).toBe(true);
  });
  it('重新被邀請後新換的憑證可以用；別人不受影響', async () => {
    const { isRevokedToken } = await import('../src/room-rules.js');
    expect(isRevokedToken(revoked, 'user-1', removedAt + 1)).toBe(false);
    expect(isRevokedToken(revoked, 'user-2', removedAt - 30)).toBe(false);
    expect(isRevokedToken(revoked, undefined, removedAt)).toBe(false);
  });
  it('舊憑證都過期之後，紀錄會清掉', async () => {
    const { pruneRevoked, ROOM_TOKEN_SECONDS } = await import('../src/room-rules.js');
    expect(pruneRevoked(revoked, removedAt + ROOM_TOKEN_SECONDS)).toEqual(revoked);
    expect(pruneRevoked(revoked, removedAt + ROOM_TOKEN_SECONDS + 61)).toEqual({});
  });
  it('控台、舞台的憑證沒帶使用者編號或簽發時間就不收（舊版憑證）', async () => {
    const { hostTokenComplete } = await import('../src/room-rules.js');
    expect(hostTokenComplete({ r: 'console', u: 'user-1', i: 1 })).toBe(true);
    expect(hostTokenComplete({ r: 'console', u: 'user-1' })).toBe(false);
    expect(hostTokenComplete({ r: 'stage', i: 1 })).toBe(false);
    expect(hostTokenComplete({ r: 'attendee' })).toBe(true);
  });
});

describe('房間定期確認主辦還是不是成員', () => {
  const conns = [
    { role: 'console', userId: 'a' }, { role: 'stage', userId: 'b' }, { role: 'console' },
    { role: null }, { role: 'attendee' },
  ];
  it('不再是成員的、沒有使用者編號的主辦連線要切斷', async () => {
    const { hostsToClose } = await import('../src/room-rules.js');
    expect(hostsToClose(conns, new Set(['a']))).toEqual([{ role: 'stage', userId: 'b' }, { role: 'console' }]);
  });
  it('資料庫查不到時不切還有編號的連線（活動當天不能因為資料庫抖一下就全場斷線）', async () => {
    const { hostsToClose } = await import('../src/room-rules.js');
    expect(hostsToClose(conns, null)).toEqual([{ role: 'console' }]);
  });
});

describe('定期清掃', () => {
  const now = 1_800_000_000_000;
  const sec = now / 1000;
  it('一條連線同時「憑證到期」又「已被移除」只算一次，剩下的主辦連線照樣排下一次確認', async () => {
    const { sweepFirstPass, hostsToClose, nextSweepAt, HOST_RECHECK_MS } = await import('../src/room-rules.js');
    const a = { role: 'console' as const, userId: 'a', exp: sec - 1, openedAt: now - 700_000 };
    const b = { role: 'console' as const, userId: 'b', exp: sec + 300, openedAt: now - 60_000 };
    const first = sweepFirstPass([a, b], now);
    expect(first.close).toEqual([{ conn: a, code: 'expired' }]);
    expect(first.alive).toEqual([b]);
    // 資料庫只回報 b 還是成員：a 已經在第一步處理掉，不會再被算一次
    const closing = hostsToClose(first.alive, new Set(['b']));
    expect(closing).toEqual([]);
    expect(nextSweepAt(first.alive.filter((c) => !closing.includes(c)), now)).toBe(now + HOST_RECHECK_MS);
  });
  it('沒有連線就不再排；只有還沒驗證的連線時，排在它的 hello 期限', async () => {
    const { nextSweepAt, HELLO_TIMEOUT_MS } = await import('../src/room-rules.js');
    expect(nextSweepAt([], now)).toBeNull();
    expect(nextSweepAt([{ role: null, openedAt: now - 4000 }], now)).toBe(now - 4000 + HELLO_TIMEOUT_MS);
  });
  it('hello 逾時的連線被關掉', async () => {
    const { sweepFirstPass, HELLO_TIMEOUT_MS } = await import('../src/room-rules.js');
    const late = { role: null, openedAt: now - HELLO_TIMEOUT_MS - 1 };
    expect(sweepFirstPass([late], now).close).toEqual([{ conn: late, code: 'hello_timeout' }]);
  });
});

describe('舞台上的抽獎：晚到的舊通知不會蓋掉新的', () => {
  const prize = { id: 'p', name: '頭獎', animation: 'slot' as const, image: null, quantity: 3, left: 3 };
  const ready = { phase: 'ready' as const, prize, count: 1, eligible: 10 };
  const spin = (seq: number, sample: string[] = ['甲', '乙']) => ({ phase: 'spinning' as const, prize, count: 1, id: `d${seq}`, seq, round: seq, sample });
  const shown = (seq: number) => ({ phase: 'revealed' as const, prize, count: 1, id: `d${seq}`, seq, round: seq, winners: [{ n: '王小明', d: '業務部' }] });

  it('選好獎項、開始、揭曉、收起來，照順序都收', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    expect(nextDraw(null, ready)).toEqual(ready);
    expect(nextDraw(ready, spin(1))).toEqual(spin(1));
    expect(nextDraw(spin(1), shown(1))).toEqual(shown(1));
    expect(nextDraw(shown(1), ready)).toEqual(ready);
    expect(nextDraw(shown(1), null)).toBeNull();
    expect(nextDraw(shown(1), spin(2))).toEqual(spin(2));
  });

  it('作廢的通知順序顛倒：已經標成作廢的不會被晚到的舊名單改回有效', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    const list = (a: boolean, b: boolean) => ({ ...shown(1), winners: [{ id: 'w1', n: '甲', d: '', v: a }, { id: 'w2', n: '乙', d: '', v: b }] });
    // 先處理的那一筆（只有甲作廢）比較晚到
    const merged = nextDraw(list(true, true), list(true, false));
    expect(merged === 'keep' ? null : merged && 'winners' in merged ? merged.winners.map((w) => w.v) : null).toEqual([true, true]);
    // 正常順序照收
    expect(nextDraw(list(false, false), list(true, false))).toEqual(list(true, false));
    expect(nextDraw(list(true, false), list(true, true))).toEqual(list(true, true));
  });

  it('重送的整輪取消只在舞台還卡在那一輪的轉動畫面時才算數', async () => {
    const { stuckSpinning } = await import('../src/room-rules.js');
    expect(stuckSpinning(spin(1), 'd1')).toBe(true);
    // 已經換成別的準備畫面、別輪在轉、已經揭曉、收起來了：都不動
    expect(stuckSpinning(ready, 'd1')).toBe(false);
    expect(stuckSpinning(spin(2), 'd1')).toBe(false);
    expect(stuckSpinning(shown(1), 'd1')).toBe(false);
    expect(stuckSpinning(null, 'd1')).toBe(false);
  });

  it('轉動中不能收起來、不能換成別的獎項的預備畫面', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    expect(nextDraw(spin(1), null)).toBe('keep');
    expect(nextDraw(spin(1), ready)).toBe('keep');
  });

  it('控台重送同一次開始：留著原本那批動畫用的名字；已經揭曉的不會退回轉動中', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    expect(nextDraw(spin(1), spin(1, []))).toEqual(spin(1));
    expect(nextDraw(shown(1), spin(1, []))).toBe('keep');
    expect(nextDraw(shown(1), spin(1))).toBe('keep');
  });

  it('比手上舊的抽獎不收；房間漏掉上一輪的揭曉時，新的一輪照樣換上去', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    expect(nextDraw(spin(2), shown(1))).toBe('keep');
    expect(nextDraw(shown(2), spin(1))).toBe('keep');
    expect(nextDraw(spin(1), spin(2))).toEqual(spin(2));
    expect(nextDraw(spin(1), shown(2))).toEqual(shown(2));
    expect(nextDraw(null, shown(3))).toEqual(shown(3));
  });

  it('畫面收起來或換成預備畫面之後，晚到的舊通知蓋不回來（房間記得看過的最大序號）', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    // 第 2 輪揭曉後收起來了，這時第 1、2 輪晚到的通知才到
    expect(nextDraw(null, shown(1), 2)).toBe('keep');
    expect(nextDraw(null, spin(2), 2)).toBe('keep');
    expect(nextDraw(null, shown(2), 2)).toBe('keep');
    expect(nextDraw(ready, spin(2, []), 2)).toBe('keep');
    expect(nextDraw(ready, shown(2), 2)).toBe('keep');
    // 新的一輪照收
    expect(nextDraw(ready, spin(3), 2)).toEqual(spin(3));
    expect(nextDraw(null, shown(3), 2)).toEqual(shown(3));
  });

  it('選獎項與收起來帶著資料庫當時最新的序號：舊的動作不收；資料庫確認沒有未揭曉時，卡在轉動中的畫面可以換掉', async () => {
    const { nextDraw } = await import('../src/room-rules.js');
    // 第 3 輪已經在轉，才收到第 2 輪結束後送出的「選獎項」「收起來」
    expect(nextDraw(spin(3), ready, 3, 2)).toBe('keep');
    expect(nextDraw(spin(3), null, 3, 2)).toBe('keep');
    expect(nextDraw(shown(3), ready, 3, 2)).toBe('keep');
    expect(nextDraw(null, ready, 3, 2)).toBe('keep');
    // 揭曉的通知漏掉了，房間還停在轉動中；資料庫說第 3 輪已經結束（base = 3）
    expect(nextDraw(spin(3), ready, 3, 3)).toEqual(ready);
    expect(nextDraw(spin(3), null, 3, 3)).toBeNull();
    expect(nextDraw(shown(3), ready, 3, 3)).toEqual(ready);
    expect(nextDraw(ready, ready, 3, 3)).toEqual(ready);
    // 房間整個漏掉第 3 輪
    expect(nextDraw(spin(2), null, 2, 3)).toBeNull();
  });

  it('抽獎的內容只給控台與舞台；報到站、參加者、還沒表明身分的連線都不給', async () => {
    const { seesDraw } = await import('../src/room-rules.js');
    expect((['console', 'stage', 'station', 'attendee', null] as const).map(seesDraw)).toEqual([true, true, false, false, false]);
  });

  it('有抽獎要顯示而舞台停在別的場景（含揭曉時）：切到抽獎場景；收起來不切', async () => {
    const { drawNeedsScene } = await import('../src/room-rules.js');
    expect(drawNeedsScene(ready, 'standby')).toBe(true);
    expect(drawNeedsScene(spin(1), 'welcome')).toBe(true);
    expect(drawNeedsScene(shown(1), 'blackout')).toBe(true);
    expect(drawNeedsScene(shown(1), 'draw')).toBe(false);
    expect(drawNeedsScene(null, 'standby')).toBe(false);
  });

  it('自訂圖片才帶是哪一張，而且只給控台與舞台；換到別的場景後，房間還記著的上一張不送出去', async () => {
    const { sceneOf } = await import('../src/room-rules.js');
    for (const role of ['console', 'stage'] as const) expect(sceneOf({ scene: 'image', image: 'x' }, role)).toEqual({ s: 'image', i: 'x' });
    for (const role of ['station', 'attendee', null] as const) expect(sceneOf({ scene: 'image', image: 'x' }, role)).toEqual({ s: 'image' });
    expect(sceneOf({ scene: 'draw', image: 'x' }, 'stage')).toEqual({ s: 'draw' });
    expect(sceneOf({ scene: 'standby' }, 'stage')).toEqual({ s: 'standby' });
  });

  it('已揭曉或預備中的抽獎畫面放超過 12 小時就丟掉；還沒揭曉的不丟', async () => {
    const { drawExpired, DRAW_KEEP_MS } = await import('../src/room-rules.js');
    const t0 = 1_800_000_000_000;
    expect(drawExpired(shown(1), t0, t0 + DRAW_KEEP_MS)).toBe(false);
    expect(drawExpired(shown(1), t0, t0 + DRAW_KEEP_MS + 1)).toBe(true);
    expect(drawExpired(ready, t0, t0 + DRAW_KEEP_MS + 1)).toBe(true);
    expect(drawExpired(spin(1), t0, t0 + DRAW_KEEP_MS * 5)).toBe(false);
    expect(drawExpired(null, t0, t0 + DRAW_KEEP_MS * 5)).toBe(false);
    expect(drawExpired(shown(1), undefined, t0)).toBe(false);
  });
});

describe('主控權（T14）', () => {
  it('只有主控裝置的控台連線算主控；還沒有人開場時沒有人是；舞台不算', () => {
    const control = { epoch: 2, key: 'k'.repeat(64) };
    expect(isHolder(control, { role: 'console', holderKey: control.key })).toBe(true);
    expect(isHolder(control, { role: 'console', holderKey: 'x'.repeat(64) })).toBe(false);
    expect(isHolder(control, { role: 'console' })).toBe(false);
    expect(isHolder(control, { role: 'stage', holderKey: control.key })).toBe(false);
    expect(isHolder(null, { role: 'console', holderKey: control.key })).toBe(false);
    expect(isHolder(undefined, { role: 'console', holderKey: control.key })).toBe(false);
  });
  it('世代編號只會往上：晚到的舊通知不收；同一個世代重送照收', () => {
    const now = { epoch: 3, key: 'a' };
    expect(nextControl(now, { epoch: 2, key: 'b' })).toBe('keep');
    expect(nextControl(now, { epoch: 3, key: 'a' })).toEqual({ epoch: 3, key: 'a' });
    expect(nextControl(now, { epoch: 4, key: 'c' })).toEqual({ epoch: 4, key: 'c' });
    expect(nextControl(null, { epoch: 1, key: 'c' })).toEqual({ epoch: 1, key: 'c' });
  });
});

describe('配對的舞台（T14，AC-LIV-02）', () => {
  it('憑證：舞台可以只帶配對編號；控台不行；沒有簽發時間的一律不行', () => {
    expect(hostTokenComplete({ r: 'stage', p: 'pair-1', i: 1 })).toBe(true);
    expect(hostTokenComplete({ r: 'stage', p: '', i: 1 })).toBe(false);
    expect(hostTokenComplete({ r: 'stage', p: 'pair-1' })).toBe(false);
    expect(hostTokenComplete({ r: 'console', p: 'pair-1', i: 1 })).toBe(false);
    expect(hostTokenComplete({ r: 'station', p: 'pair-1', i: 1 })).toBe(false);
  });
  it('解除配對前簽發的憑證不能再用；之後重新配對（新的編號）不受影響；不會和使用者編號撞在一起', () => {
    const revoked = { 'p:pair-1': 100 };
    expect(isRevokedToken(revoked, revokeKey({ p: 'pair-1' }), 100)).toBe(true);
    expect(isRevokedToken(revoked, revokeKey({ p: 'pair-2' }), 50)).toBe(false);
    expect(isRevokedToken(revoked, revokeKey({ u: 'pair-1' }), 50)).toBe(false);
    expect(revokeKey({ u: 'user-1', p: 'pair-1' })).toBe('user-1');
    expect(revokeKey({})).toBeUndefined();
  });
  it('定期確認：配對失效的舞台要切斷；配對編號掛在控台連線上的一律切斷', () => {
    const now = 1_000_000;
    const conns = [
      { role: 'stage', pairing: 'a', pairOkAt: now }, { role: 'stage', pairing: 'b', pairOkAt: now }, { role: 'console', pairing: 'a' },
      { role: 'stage', userId: 'u1' }, { role: 'attendee' },
    ];
    expect(hostsToClose(conns, new Set(['u1']), new Set(['a']), now)).toEqual([conns[1], conns[2]]);
    expect(hostsToClose(conns, null, new Set(['a', 'b']), now)).toEqual([conns[2]]);
  });
  it('審查回歸：資料庫查不到時，配對的舞台不能一直放著——超過 45 秒沒確認到「還有效」就切斷（解除配對後 1 分鐘內一定停止顯示）', () => {
    const now = 1_000_000;
    const fresh = { role: 'stage', pairing: 'a', pairOkAt: now - 30_000 };
    const stale = { role: 'stage', pairing: 'b', pairOkAt: now - PAIR_UNVERIFIED_MS - 1 };
    const never = { role: 'stage', pairing: 'c' };
    const member = { role: 'stage', userId: 'u1' };
    // 查不到：剛確認過的先留著，太久沒確認到的切斷；登入的成員照舊（查不到不切）
    expect(hostsToClose([fresh, stale, never, member], null, null, now)).toEqual([stale, never]);
    // 每 30 秒確認一次：最後一次確認成功之後，第二次查不到（60 秒）一定切
    expect(hostsToClose([{ role: 'stage', pairing: 'a', pairOkAt: now }], null, null, now + 30_000)).toEqual([]);
    expect(hostsToClose([{ role: 'stage', pairing: 'a', pairOkAt: now }], null, null, now + 60_000)).toHaveLength(1);
    expect(PAIR_UNVERIFIED_MS + 30_000).toBeLessThanOrEqual(90_000);
  });
});

describe('自動揭曉的時刻由房間算（審查回歸：等資料庫鎖的時間不能算進倒數）', () => {
  const prize = { id: 'p', name: '頭獎', kind: 'normal', animation: 'slot' } as never;
  const started = (sample: string[] = []): DrawView => ({ phase: 'spinning', prize, count: 1, id: 'd', seq: 1, round: 1, sample, auto: { s: 3, epoch: 2 } });
  const autoOf = (v: DrawView | null | 'keep') => (v && v !== 'keep' && v.phase === 'spinning' ? v.auto : undefined);
  it('把轉動畫面送出去的那一刻才起算；沒設自動揭曉的、其他階段不動', () => {
    expect(autoOf(stampDraw(started(), 50_000))).toEqual({ s: 3, epoch: 2, at: 53_000 });
    const manual: DrawView = { ...started(), auto: undefined } as DrawView;
    expect(stampDraw(manual, 50_000)).toBe(manual);
    expect(stampDraw(null, 50_000)).toBeNull();
  });
  it('同一輪重送開始：還是原本的時刻，不會重新起算', () => {
    const room = stampDraw(started(['甲']), 50_000);
    const again = nextDraw(room, started(), 1);
    expect(autoOf(stampDraw(again as DrawView, 90_000))).toEqual({ s: 3, epoch: 2, at: 53_000 });
  });
  it('控台：請求的回應（沒有時刻）比房間的通知早到或晚到，最後都是房間算的那一個', () => {
    const room = stampDraw(started(['甲']), 50_000)!;
    expect(autoOf(nextDraw(started(), room, 1))).toMatchObject({ at: 53_000 });
    expect(autoOf(nextDraw(room, started(), 1))).toMatchObject({ at: 53_000 });
  });
});

describe('抽獎畫面依角色分送（審查回歸：遮名不讓全名到舞台，AC-DRW-12）', () => {
  const prize = { id: 'p', name: '頭獎', kind: 'normal', animation: 'slot' } as never;
  const spin = { phase: 'spinning' as const, prize, count: 1, id: 'd', seq: 1, round: 1, sample: ['王小明', '林美君'], mask: true };
  const shown = { phase: 'revealed' as const, prize, count: 1, id: 'd', seq: 1, round: 1, winners: [{ id: 'w', n: '王小明', d: '業務部' }], mask: true };
  it('選了遮名：舞台拿到遮好的轉動名字與得獎者；控台拿完整的；兩邊都沒有 mask 欄位', () => {
    expect(drawFor('stage', spin)).toMatchObject({ sample: ['王○明', '林○君'] });
    expect(JSON.stringify(drawFor('stage', shown))).not.toContain('王小明');
    expect(drawFor('stage', shown)).toMatchObject({ winners: [{ n: '王○明', d: '業務部' }] });
    expect(drawFor('console', shown)).toMatchObject({ winners: [{ n: '王小明' }] });
    for (const role of ['stage', 'console'] as const) expect(drawFor(role, shown)).not.toHaveProperty('mask');
  });
  it('自動揭曉的時刻只給控台；舞台拿不到（它等揭曉的訊息，不自己倒數）；房間記著的那一份不動', () => {
    const auto = { s: 3, at: 123, epoch: 2 };
    for (const mask of [true, false]) {
      const view = { ...spin, mask, auto };
      expect(drawFor('console', view)).toMatchObject({ auto });
      expect(drawFor('stage', view)).not.toHaveProperty('auto');
      expect(view.auto).toBe(auto);
    }
  });
  it('沒選遮名照原樣；準備中與收起來不動', () => {
    expect(drawFor('stage', { ...shown, mask: false })).toMatchObject({ winners: [{ n: '王小明' }] });
    expect(drawFor('stage', null)).toBeNull();
    const ready = { phase: 'ready' as const, prize, count: 1, eligible: 3 };
    expect(drawFor('stage', ready)).toBe(ready);
  });
});
