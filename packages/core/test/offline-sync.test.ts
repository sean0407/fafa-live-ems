import qrcode from 'qrcode-generator';
import { describe, expect, it } from 'vitest';
import {
  CHAIN_START, SYNC_CODE_MAX_CHARS, base41Decode, base41Encode, bitsFromShortIds, chainBreak, chainRecord, decodeSyncCode, encodeSyncCode,
  looksLikeSyncCode, makeSyncFile, mergeStationHere, parseStationRecord, readSyncFile, recordIntact, sha256Hex, shortIdsFromBits,
  snapshotNewer, stationHere, type StationRecord, type StationRecordBody, type StationSnapshot, type SyncFile,
} from '../src/index.js';

const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const webHash = async (data: string | Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data))), (b) => b.toString(16).padStart(2, '0')).join('');
const key = new Uint8Array(32).fill(3);
const otherKey = new Uint8Array(32).fill(4);
const device = '00112233aabbccdd';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const body = (seq: number, over: Partial<StationRecordBody> = {}): StationRecordBody => ({ seq, id: uuid(seq), kind: 'checkin', s: seq, method: 'qr', at: new Date(1_800_000_000_000 + seq * 1000).toISOString(), since: 30, ...over });
function chain(bodies: StationRecordBody[]): StationRecord[] {
  const out: StationRecord[] = [];
  for (const b of bodies) out.push(chainRecord(device, out.at(-1)?.hash ?? CHAIN_START, b));
  return out;
}

describe('同步版 SHA-256', () => {
  it('和標準答案一樣（含空字串、跨區塊長度、中文）', async () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const n of [1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000]) {
      const bytes = randomBytes(n);
      expect(sha256Hex(bytes)).toBe(await webHash(bytes));
    }
    expect(sha256Hex('王小明')).toBe(await webHash('王小明'));
  });
});

describe('離線紀錄', () => {
  it('一筆接一筆：連續的過，少一筆、改內容、換順序都對得出來', () => {
    const records = chain([body(1), body(2, { kind: 'cancel', method: 'search' }), body(3, { kind: 'walk_in', method: 'walk_in', s: undefined, walkIn: { name: '陳來賓', category: 'guest', table: null } })]);
    expect(chainBreak(records)).toBe(-1);
    expect(chainBreak(records.slice(1))).toBe(-1); // 前面清掉了，剩下的還是連續
    expect(chainBreak([records[0]!, records[2]!])).toBe(1);
    expect(chainBreak([records[0]!, { ...records[1]!, s: 99 }, records[2]!])).toBe(1);
    expect(recordIntact({ ...records[2]!, walkIn: { name: '別人', category: 'guest', table: null } })).toBe(false);
  });

  it('形狀不對的紀錄不收', () => {
    const [r] = chain([body(1)]);
    expect(parseStationRecord(r)).toEqual(r);
    expect(parseStationRecord(JSON.parse(JSON.stringify(r)))).toEqual(r);
    for (const bad of [
      null, 'x', { ...r, seq: 0 }, { ...r, id: 'nope' }, { ...r, device: 'XYZ' }, { ...r, at: 'yesterday' }, { ...r, kind: 'draw' },
      { ...r, s: undefined }, { ...r, w: uuid(9) }, { ...r, s: 1.5 }, { ...r, method: 'walk_in' }, { ...r, hash: 'short' },
      { ...r, kind: 'cancel', method: 'qr' }, { ...r, walkIn: { name: 'a', category: 'guest', table: null } },
      { ...r, kind: 'walk_in', method: 'walk_in', s: undefined, walkIn: { name: '', category: 'guest', table: null } },
      { ...r, kind: 'walk_in', method: 'walk_in', s: undefined, walkIn: { name: 'x'.repeat(101), category: 'guest', table: null } },
    ]) expect(parseStationRecord(bad)).toBeNull();
    // 多出來的欄位不會跟著進來
    expect(parseStationRecord({ ...r, extra: 'x' })).toEqual(r);
  });

  it('這一站認定誰已報到：最早一筆為準、取消就拿掉、現場新增的人另外記', () => {
    const here = stationHere([[1, 100], [2, 200]], [
      body(5, { s: 1 }),                                   // 已經報到過：時間不變
      body(6, { s: 3 }),
      body(7, { s: 2, kind: 'cancel', method: 'search' }),
      body(8, { kind: 'walk_in', method: 'walk_in', s: undefined, walkIn: { name: '來賓', category: 'guest', table: null } }),
      body(9, { s: 3, kind: 'cancel', method: 'search' }),
      body(10, { s: 3 }),
    ]);
    expect([...here.keys()].sort()).toEqual(['1', '3', `w:${uuid(8)}`]);
    expect(here.get('1')).toBe(100);
    expect(here.get('3')).toBe(Math.floor(Date.parse(body(10).at) / 1000));
    // 傳進來的順序亂了也一樣（照序號套）
    const shuffled = stationHere([[1, 100]], [body(3, { s: 7, kind: 'cancel', method: 'search' }), body(2, { s: 7 })]);
    expect(shuffled.has('7')).toBe(false);
  });
});

describe('同步碼', () => {
  it('英數編碼來回一樣；壞掉的字解不出來', () => {
    for (let n = 0; n <= 300; n++) {
      const bytes = n === 300 ? new Uint8Array(300).fill(255) : randomBytes(n);
      const text = base41Encode(bytes);
      expect(text).toMatch(/^[0-9A-Z$*\-.:]*$/);
      expect(Array.from(base41Decode(text)!)).toEqual(Array.from(bytes));
    }
    expect(base41Decode('A')).toBeNull();
    expect(base41Decode('ab')).toBeNull();
    expect(base41Decode(':::')).toBeNull(); // 超過兩個位元組放得下的數字
  });

  it('位元和短編號來回一樣', () => {
    for (let round = 0; round < 50; round++) {
      const ids = [...new Set(Array.from({ length: round * 8 }, () => { const [hi, lo] = randomBytes(2); return ((hi! << 8 | lo!) % 5000) + 1; }))];
      expect(shortIdsFromBits(bitsFromShortIds(ids))).toEqual([...ids].sort((a, b) => a - b));
    }
    expect(bitsFromShortIds([]).length).toBe(0);
    expect(bitsFromShortIds([8]).length).toBe(1);
    expect(bitsFromShortIds([9]).length).toBe(2);
  });

  it('編出來的解得回來；別場活動、別的金鑰、被改過的都不收', async () => {
    const data = { device, name: '入口／一號機', n: 7, at: 1_800_000_000, rosterVersion: 42, ids: [1, 2, 5, 3000], gone: [4, 77] };
    const text = await encodeSyncCode(key, 'abc123', data);
    expect(looksLikeSyncCode(text)).toBe(true);
    expect(looksLikeSyncCode('https://x.test/a/abc123#t=1-abcdefghijkl')).toBe(false);
    expect(await decodeSyncCode(key, 'abc123', text)).toEqual(data);
    expect(await decodeSyncCode(key, 'abc123', `  ${text.toLowerCase()} `)).toEqual(data); // 手打或貼上：大小寫、空白不影響
    expect(await decodeSyncCode(key, 'zzz999', text)).toEqual({ error: 'mac' });
    expect(await decodeSyncCode(otherKey, 'abc123', text)).toEqual({ error: 'mac' });
    // 改掉一個人的位元
    const i = text.length - 20;
    const flipped = text.slice(0, i) + (text[i] === '0' ? '1' : '0') + text.slice(i + 1);
    expect(await decodeSyncCode(key, 'abc123', flipped)).toHaveProperty('error');
    expect(await decodeSyncCode(key, 'abc123', 'FS1:000')).toEqual({ error: 'format' });
    expect(await decodeSyncCode(key, 'abc123', 'hello')).toEqual({ error: 'format' });
    expect(await decodeSyncCode(key, 'abc123', text.slice(0, -3))).toHaveProperty('error');
  });

  it('站名太長會切在完整的字上，不會解不回來', async () => {
    const text = await encodeSyncCode(key, 'abc123', { device, name: '很長的站名'.repeat(10), n: 1, at: 1, rosterVersion: 0, ids: [], gone: [] });
    const back = await decodeSyncCode(key, 'abc123', text);
    expect('error' in back).toBe(false);
    expect((back as { name: string }).name).toBe('很長的站名'.repeat(3));
  });

  it('3,000 人的名單一個 QR 裝得下（英數模式、格子不超過 85×85）', async () => {
    // 最難壓的情況：一半的人已報到、位置隨機
    const ids = Array.from({ length: 3000 }, (_, i) => i + 1).filter((s) => (s * 2654435761) % 7 < 4);
    const text = await encodeSyncCode(key, 'abc123', { device, name: '入口 1 號機', n: 3, at: 1_800_000_000, rosterVersion: 12, ids, gone: [] });
    expect(text.length).toBeLessThan(700);
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Alphanumeric');
    qr.make();
    expect(qr.getModuleCount()).toBeLessThanOrEqual(85);
    expect((await decodeSyncCode(key, 'abc123', text) as { ids: number[] }).ids).toEqual(ids);
    // 短編號用到 20,000（重新匯入很多次）也還在一個 QR 的上限內
    const big = await encodeSyncCode(key, 'abc123', { device, name: 'x', n: 1, at: 1, rosterVersion: 1, ids: [20000], gone: [] });
    expect(big.length).toBeLessThan(100);
  });

  it('審查回歸：名單重新匯入過很多次、短編號很分散，3,000 人還是一個 QR 裝得下，解得回來', async () => {
    // 3,000 人全部報到：前 1,000 人是最早匯入的（1～1000），其餘 2,000 人是第八次匯入的（21001～23000）
    const ids = [...Array.from({ length: 1000 }, (_, i) => i + 1), ...Array.from({ length: 2000 }, (_, i) => 21001 + i)];
    const whole = await encodeSyncCode(key, 'abc123', { device, name: '入口', n: 1, at: 1, rosterVersion: 1, ids, gone: [] });
    expect(whole.length).toBeLessThan(100);
    expect((await decodeSyncCode(key, 'abc123', whole) as { ids: number[] }).ids).toEqual(ids);
    // 同一份名單、一半的人報到、位置隨機：位元從第一個有人的地方算起，舊編號那一大段空白不占位置
    const late = Array.from({ length: 3000 }, (_, i) => 21001 + i).filter((v) => (v * 2654435761) % 7 < 4);
    const text = await encodeSyncCode(key, 'abc123', { device, name: '入口', n: 1, at: 1, rosterVersion: 1, ids: late, gone: [21003, 23999] });
    expect(text.length).toBeLessThan(700);
    expect(await decodeSyncCode(key, 'abc123', text)).toMatchObject({ ids: late, gone: [21003, 23999] });
    // 兩段各一半隨機（最難壓）：3,000 人、編號到 24,000，也在上限內
    const mixed = [...Array.from({ length: 3000 }, (_, i) => i + 1), ...Array.from({ length: 3000 }, (_, i) => 21001 + i)].filter((v) => (v * 2654435761) % 7 < 4);
    const hard = await encodeSyncCode(key, 'abc123', { device, name: '入口', n: 1, at: 1, rosterVersion: 1, ids: mixed, gone: [] });
    expect(hard.length).toBeLessThanOrEqual(SYNC_CODE_MAX_CHARS);
    expect((await decodeSyncCode(key, 'abc123', hard) as { ids: number[] }).ids).toEqual(mixed);
  });

  it('兩種寫法（位元、連續區段）隨機內容都解得回來', async () => {
    for (let round = 0; round < 40; round++) {
      const span = round % 2 ? 50_000 : 400;
      const ids = [...new Set(Array.from({ length: round * 5 }, () => { const [hi, lo] = randomBytes(2); return ((hi! << 8 | lo!) % span) + 1; }))].sort((a, b) => a - b);
      const gone = ids.filter((_, i) => i % 7 === 0).map((v) => v + span);
      const text = await encodeSyncCode(key, 'abc123', { device, name: 'x', n: round, at: 5, rosterVersion: 1, ids, gone });
      expect(await decodeSyncCode(key, 'abc123', text)).toMatchObject({ ids, gone });
    }
  });

  it('同一站：次數比較大的才取代先前那一份', () => {
    expect(snapshotNewer({ n: 1 }, undefined)).toBe(true);
    expect(snapshotNewer({ n: 3 }, { n: 2 })).toBe(true);
    expect(snapshotNewer({ n: 2 }, { n: 2 })).toBe(false);
    expect(snapshotNewer({ n: 1 }, { n: 2 })).toBe(false);
  });

  it('控台合併：伺服器的狀態加上各站最新一份取聯集；名單裡沒有的短編號不算', () => {
    const byShort = new Map([[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']]);
    const snap = (d: string, ids: number[], walkIns: StationSnapshot['walkIns'] = [], gone: number[] = []): StationSnapshot => ({ device: d, name: d, n: 1, at: 1, rosterVersion: 1, ids, gone, via: 'code', walkIns });
    const merged = mergeStationHere(['a'], byShort, [snap('x', [1, 2, 99]), snap('y', [2, 3, 99, 100], [{ id: uuid(1), name: '來賓', category: 'guest', table: null, here: true }, { id: uuid(2), name: '走了', category: 'guest', table: null, here: false }])]);
    expect([...merged.here].sort()).toEqual(['a', 'b', 'c']);
    expect(merged).toMatchObject({ added: 2, unknown: 2, walkIns: 1 });
    // 同一站換成新的一份（取消了 2）：聯集跟著變
    expect([...mergeStationHere(['a'], byShort, [snap('x', [1])]).here]).toEqual(['a']);
    // 審查回歸：伺服器先前說 a 已報到，x 站在沒有網路時取消了他 → 不算已報到；別站照舊資料說他在也一樣
    const cancelled = mergeStationHere(['a', 'b'], byShort, [snap('x', [2], [], [1]), snap('y', [1, 2, 3])]);
    expect([...cancelled.here].sort()).toEqual(['b', 'c']);
    expect(cancelled).toMatchObject({ added: 1, removed: 1 });
    // 同一站後來又幫他報到：新的一份裡他在 ids、不在 gone
    expect([...mergeStationHere(['a', 'b'], byShort, [snap('x', [1, 2])]).here].sort()).toEqual(['a', 'b']);
    // 交換律：各站的順序不影響結果
    const a = mergeStationHere([], byShort, [snap('x', [1, 2]), snap('y', [3])]).here;
    const b = mergeStationHere([], byShort, [snap('y', [3]), snap('x', [1, 2])]).here;
    expect([...a].sort()).toEqual([...b].sort());
  });
});

describe('同步檔', () => {
  const records = chain([body(1), body(2, { kind: 'walk_in', method: 'walk_in', s: undefined, walkIn: { name: '陳來賓', category: 'guest', table: 'A1' } })]);
  const file: SyncFile = {
    eventCode: 'abc123', device, name: '入口', n: 4, at: 1_800_000_000, rosterVersion: 9, ids: [1, 7], gone: [3],
    walkIns: [{ id: uuid(2), name: '陳來賓', category: 'guest', table: 'A1', here: true }], records,
  };

  it('匯出的讀得回來', async () => {
    const text = await makeSyncFile(key, file);
    expect(await readSyncFile(key, 'abc123', text)).toEqual(file);
  });

  it('別場活動、別的金鑰、被改過、不是同步檔的都不收', async () => {
    const text = await makeSyncFile(key, file);
    expect(await readSyncFile(key, 'other1', text)).toEqual({ error: 'event' });
    expect(await readSyncFile(otherKey, 'abc123', text)).toEqual({ error: 'mac' });
    const edit = (change: (x: Record<string, unknown>) => void) => { const x = JSON.parse(text) as Record<string, unknown>; change(x); return JSON.stringify(x); };
    expect(await readSyncFile(key, 'abc123', edit((x) => { (x.ids as number[]).push(8); }))).toEqual({ error: 'mac' });
    expect(await readSyncFile(key, 'abc123', edit((x) => { (x.walkIns as { name: string }[])[0]!.name = '別人'; }))).toEqual({ error: 'mac' });
    expect(await readSyncFile(key, 'abc123', edit((x) => { x.name = '別站'; }))).toEqual({ error: 'mac' });
    // 紀錄的內容被改（雜湊沒改）：整份不收
    expect(await readSyncFile(key, 'abc123', edit((x) => { (x.records as { s: number }[])[0]!.s = 500; }))).toEqual({ error: 'format' });
    expect(await readSyncFile(key, 'abc123', edit((x) => { (x.records as unknown[]).pop(); }))).toEqual({ error: 'mac' });
    expect(await readSyncFile(key, 'abc123', '{"hello":1}')).toEqual({ error: 'format' });
    expect(await readSyncFile(key, 'abc123', 'not json')).toEqual({ error: 'format' });
    expect(await readSyncFile(key, 'abc123', edit((x) => { x.ids = [0]; }))).toEqual({ error: 'format' });
  });
});

describe('第幾輪（退回並清除過的活動）', () => {
  it('沒退回過的紀錄指紋和以前一樣；輪次改掉會驗不過', () => {
    const body = { seq: 1, id: 'aaaaaaaa-1111-4222-8333-444444444444', kind: 'checkin' as const, method: 'search' as const, s: 3, at: '2027-01-22T10:00:00.000Z', since: 0 };
    const [old, next] = [chainRecord('d'.repeat(16), CHAIN_START, body), chainRecord('d'.repeat(16), CHAIN_START, { ...body, g: 1 })];
    expect('g' in old).toBe(false);
    expect(next.hash).not.toBe(old.hash);
  });
});
