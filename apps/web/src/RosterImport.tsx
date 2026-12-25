import { Fragment, useMemo, useRef, useState } from 'react';
import {
  buildRoster, CATEGORY_LABELS, columnName, decodeText, findHeaderRow, findIdNumberColumns, guessMapping, parseCsv,
  MAX_FILE_BYTES, secretColumns, secretColumnsInFile, tableWidth, ROSTER_BATCH, ROSTER_FIELDS, ROSTER_FIELD_LABELS, ROSTER_TEMPLATE, setColumn, TABLE_FILE_MESSAGES, TableFileError, tableFileMessage, VERIFY_CODE_CLEAR, verifyCodeConflict,
  type Category, type Mapping, type RosterField, type RosterRow, type RowNotice, type RowProblem, type Sheet, type Table,
} from '@fafa/core';
import { api, ApiError } from './supabase';
import { useAsync } from './hooks';
import { useUnsaved } from './unsaved';
import { Help } from './Help';


interface Candidate { id: string; employeeNo: string | null; department: string | null; category: Category; table: string | null }
interface Ask { row: number; name: string; employeeNo: string | null; department: string | null; category: Category; chosen: string | null; candidates: Candidate[]; sameName: number }
interface Preview {
  rosterVersion: number; staged: number; expected: number;
  duplicates: { employeeNo: string; rows: number[] }[];
  /** 匯入後姓名和驗證碼都一樣的人：檔案裡的列、會留在名單上的人數、要不要移除還沒決定的人數 */
  codeClashes: { rows: number[]; kept: number; removable: number }[];
  added: number; updated: number; unchanged: number; removable: number; removableSample: string[]; kept: number;
  /** 檔案裡沒有的人當中，已經得獎（揭曉了、沒有作廢）的人數。這幾位排在 removableSample 的最前面 */ removableWinners?: number;
  ask: Ask[]; askTotal: number; trial: boolean; limit: number; totalLimit: number; currentTotal: number; walkIns: number;
}
interface Summary { added: number; updated: number; removed: number; total: number }

/** touched：改過的列（檔案裡的列號），修好了也留在畫面上，不會打到一半就消失 */
type MapStep = { at: 'map'; fileName: string; table: Table; mapping: Mapping; touched: number[];
  /** 欄名在第幾列（從 0 算起） */ header: number;
  /** 在 Excel 是隱藏的列；要不要一起匯入 */ hidden: number[]; withHidden: boolean;
  /** 由合併儲存格帶下來、還沒改過的格子 */ carried: string[];
  /** 舊系統的造字被解成的字 */ replaced?: string[] | undefined;
  /** 選過「驗證碼」的欄：改成不匯入之後內容也不顯示 */ masked: number[];
  /** 檔案裡任何一個欄名列標過驗證碼或密碼的欄：換欄名列也不解除 */ secret: number[];
  /** 上傳後伺服器說分不出是誰的列（檔案本身沒有錯，畫面要自己列出來） */ flagged: number[];
  /** 選檔案之後在這裡改過（格子、不要的列、每一欄是什麼）：離開就要重做 */ edited: boolean };
type Step =
  | { at: 'pick' }
  | { at: 'blocked'; fileName: string; columns: string[] }
  | MapStep
  | { at: 'uploading'; fileName: string; sent: number; total: number }
  | { at: 'preview'; /** 回去改用的 */ from: MapStep; fileName: string; batch: string; rows: RosterRow[]; lines: number[]; /** Excel 裡隱藏、沒有匯入的列數 */ hiddenOut: number; preview: Preview; choices: Record<string, string>; remove: boolean | null; stale: boolean };

/** 把選到的檔案讀成表格。檔案只在這台電腦上解析，還沒送出去。 */
export const readTable = async (file: File): Promise<Table> =>
  openFile(file, async (bytes) => (await import('@fafa/core/xlsx')).readXlsx(bytes), ({ table }) => table);
/** 名單用：另外帶著 Excel 的合併儲存格與隱藏的列。 */
const readRoster = (file: File): Promise<Sheet> =>
  openFile(file, async (bytes) => (await import('@fafa/core/xlsx')).readSheet(bytes), ({ table, replaced }) => ({ table, hidden: [], carried: [], replaced }));
async function openFile<T>(file: File, excel: (bytes: Uint8Array) => Promise<T>, csv: (sheet: { table: Table; replaced: string[] }) => T): Promise<T> {
  if (file.size > MAX_FILE_BYTES) throw new TableFileError('too_large');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return excel(bytes);
  // 舊版 .xls 或加了密碼的檔案（開頭是 D0 CF）
  if ((bytes[0] === 0xd0 && bytes[1] === 0xcf) || /\.xlsx?$/i.test(file.name)) throw new TableFileError('old_or_locked');
  const { text, replaced } = decodeText(bytes);
  return csv({ table: parseCsv(text), replaced });
}

export async function downloadTemplate(): Promise<void> {
  const { writeXlsx } = await import('@fafa/core/xlsx');
  const bytes = writeXlsx([
    { name: '名單', rows: [ROSTER_TEMPLATE.header], widths: ROSTER_TEMPLATE.widths, textColumns: ROSTER_TEMPLATE.textColumns },
    { name: '填寫說明', rows: ROSTER_TEMPLATE.help, widths: [30, 10, 64] },
  ]);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = '名單範本.xlsx';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const describe = (c: Candidate) =>
  [c.employeeNo ? `編號 ${c.employeeNo}` : '沒有編號', CATEGORY_LABELS[c.category], c.department, c.table && `桌次 ${c.table}`].filter(Boolean).join('・');

export function RosterImport({ eventId, onDone }: { eventId: string; onDone: (message: string) => void }) {
  const [step, setStep] = useState<Step>({ at: 'pick' });
  const { error, busy, run } = useAsync();
  const [fileError, setFileError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  // 在表格裡改過的、已經上傳但還沒按「確認匯入」的：都還沒進名單
  useUnsaved('匯入名單', step.at === 'uploading' || step.at === 'preview' || (step.at === 'map' && step.edited));

  function reset() {
    setStep({ at: 'pick' });
    setFileError('');
    if (input.current) input.current.value = '';
  }

  function pick(file: File | undefined) {
    if (!file) return;
    setFileError('');
    void run(async () => {
      let sheet: Sheet;
      try {
        sheet = await readRoster(file);
      } catch (e) {
        setFileError(e instanceof TableFileError ? tableFileMessage(e) : TABLE_FILE_MESSAGES.not_xlsx);
        return;
      }
      if (sheet.table.length < 2) { setFileError('這個檔案裡沒有名單。第一列要是標題，第二列開始才是人。'); return; }
      openAt(file.name, { ...sheet, secret: secretColumnsInFile(sheet.table), masked: [] }, findHeaderRow(sheet.table), false);
    });
  }

  /** 用這一列當欄名打開對應畫面；證號的標題也看這一列。先前遮住的欄繼續遮，也不自動對應成別的 */
  function openAt(fileName: string, { table, hidden, carried, replaced, secret, masked }: Sheet & Pick<MapStep, 'secret' | 'masked'>, header: number, edited: boolean) {
    const idColumns = findIdNumberColumns(table, header);
    if (idColumns.length > 0) { setStep({ at: 'blocked', fileName, columns: idColumns.map((c) => c.label) }); return; }
    const guess = guessMapping(table[header] ?? []);
    const mapping = Object.fromEntries(ROSTER_FIELDS.map((f) => [f, f !== 'verifyCode' && guess[f] !== null && (masked.includes(guess[f]) || secret.includes(guess[f])) ? null : guess[f]])) as Mapping;
    setStep({ at: 'map', fileName, table, hidden, carried, replaced, header, withHidden: false, mapping, touched: [], masked, secret, flagged: [], edited });
  }

  function check(s: MapStep) {
    const built = buildRoster(s.table, s.mapping, s.touched, s);
    if (built.rows.length === 0 || built.problems.length > 0) return; // 畫面上已經標出來，按鈕也按不下去
    void run(async () => {
      setStep({ at: 'uploading', fileName: s.fileName, sent: 0, total: built.rows.length });
      try {
        const { batch } = await api<{ batch: string }>(`/events/${eventId}/imports`, { method: 'POST', body: JSON.stringify({ fileName: s.fileName, rows: built.rows.length }) });
        for (let i = 0; i < built.rows.length; i += ROSTER_BATCH) {
          await api(`/events/${eventId}/imports/${batch}/rows`, { method: 'PUT', body: JSON.stringify({ rows: built.rows.slice(i, i + ROSTER_BATCH) }) });
          setStep({ at: 'uploading', fileName: s.fileName, sent: Math.min(i + ROSTER_BATCH, built.rows.length), total: built.rows.length });
        }
        const { preview } = await api<{ preview: Preview }>(`/events/${eventId}/imports/${batch}/preview`, { method: 'POST', body: JSON.stringify({ choices: {} }) });
        setStep({ at: 'preview', from: s, fileName: s.fileName, batch, rows: built.rows, lines: built.lines, hiddenOut: s.withHidden ? 0 : built.hidden.length, preview, choices: {}, remove: null, stale: false });
      } catch (e) {
        setStep(s);
        throw e;
      }
    });
  }

  function rePreview(s: Extract<Step, { at: 'preview' }>, wanted: Record<string, string>) {
    void run(async () => {
      const ask = (choices: Record<string, string>) =>
        api<{ preview: Preview }>(`/events/${eventId}/imports/${s.batch}/preview`, { method: 'POST', body: JSON.stringify({ choices }) }).then((r) => r.preview);
      let choices = wanted;
      let preview = await ask(choices);
      // 以伺服器認定成立的選擇為準（例如那個人剛被別人改了名字，選擇就不成立了）；有出入就用成立的那些再預覽一次，
      // 畫面上看到的、等一下送出去套用的、伺服器記下來的，三邊才會一樣。
      const valid = Object.fromEntries(preview.ask.filter((a) => a.chosen).map((a) => [String(a.row), a.chosen as string]));
      if (JSON.stringify(Object.entries(valid).sort()) !== JSON.stringify(Object.entries(choices).sort())) {
        choices = valid;
        preview = await ask(choices);
      }
      // 重新預覽後，會被移除的人可能不一樣了：「留著／移除」要重新選，不沿用上一次的決定
      setStep({ ...s, preview, choices, remove: null, stale: false });
    });
  }

  function apply(s: Extract<Step, { at: 'preview' }>) {
    void run(async () => {
      try {
        const { summary } = await api<{ summary: Summary }>(`/events/${eventId}/imports/${s.batch}/apply`, {
          method: 'POST', body: JSON.stringify({ choices: s.choices, remove: s.remove === true, rosterVersion: s.preview.rosterVersion }),
        });
        reset();
        onDone(`匯入完成：新增 ${summary.added} 人、更新 ${summary.updated} 人、移除 ${summary.removed} 人。名單現在共 ${summary.total} 人。`);
      } catch (e) {
        if (e instanceof ApiError && (e.code === 'roster_changed' || e.code === 'import_bad_choices')) setStep({ ...s, stale: true });
        if (e instanceof ApiError && e.code === 'import_not_found') reset();
        throw e;
      }
    });
  }

  function cancel(s: Extract<Step, { at: 'preview' }>, to?: MapStep) {
    void run(async () => {
      await api(`/events/${eventId}/imports/${s.batch}`, { method: 'DELETE' }).catch(() => undefined);
      if (to) setStep(to); else reset();
    });
  }

  return (
    <section className="card stack" data-testid="roster-import">
      <h2 style={{ margin: 0 }}>匯入名單</h2>
      {step.at === 'pick' && (
        <>
          <label className="drop" data-over={over || undefined}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); if (!busy) pick(e.dataTransfer.files[0]); }}>
            <strong>選擇名單檔案</strong>
            <span>或把 Excel、CSV 拖進來</span>
            <input ref={input} className="sr-only" type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
          </label>
          <div className="row">
            <button type="button" onClick={() => void run(downloadTemplate)}>下載名單範本</button>
            <span className="muted">不要放身分證字號</span>
          </div>
          {fileError && <p className="error" role="alert">{fileError}</p>}
        </>
      )}

      {step.at === 'blocked' && (
        <>
          <div className="warn" role="alert">
            <strong>這個檔案沒有匯入。</strong>
            <p style={{ margin: '4px 0 0' }}>
              {step.columns.join('、')} 看起來是身分證字號或居留證號。系統不收這些號碼。請在 Excel 把這一欄刪掉、存檔後再匯入。
            </p>
          </div>
          <div className="row"><button type="button" onClick={reset}>選別的檔案</button></div>
        </>
      )}

      {step.at === 'map' && <MapPane s={step} busy={busy} onChange={setStep} onGo={() => check(step)} onBack={reset} onFirstRow={() => openAt(step.fileName, { ...step, masked: [...step.masked, ...(step.mapping.verifyCode === null ? [] : [step.mapping.verifyCode])] }, 0, true)} />}

      {step.at === 'uploading' && (
        <>
          <p style={{ margin: 0 }} role="status">正在上傳「{step.fileName}」… {step.sent} / {step.total} 列</p>
          <progress value={step.sent} max={step.total} aria-label="上傳進度" />
        </>
      )}

      {step.at === 'preview' && <PreviewPane s={step} busy={busy} onChoices={(c) => rePreview(step, c)} onRemove={(remove) => setStep({ ...step, remove })} onApply={() => apply(step)} onCancel={() => cancel(step)} onFix={() => cancel(step, { ...step.from, flagged: [...new Set([...step.preview.duplicates.flatMap((d) => d.rows), ...step.preview.codeClashes.filter((c) => c.rows.length + c.kept + (step.remove === true ? 0 : c.removable) > 1).flatMap((c) => c.rows)].map((n) => step.lines[n - 1] ?? n))].sort((a, b) => a - b) })} onRefresh={() => rePreview(step, step.choices)} />}

      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** 還沒有問題時先給看幾列，確認欄位對對了 */
const PEEK = 5;
/** 列號太多時只寫前面幾個 */
const some = (lines: number[], max = 10): string => `${lines.slice(0, max).join('、')}${lines.length > max ? ` …等 ${lines.length}` : ''}`;
/** 一次最多列幾列有問題的，修好會接著出現 */
const SHOW = 100;

/**
 * 檔案的內容直接攤成表格：每一欄上面選「這是什麼」，有問題的格子標紅、原地改。改的是這次匯入的內容，不會動到原本的檔案。
 */
function MapPane({ s, busy, onChange, onGo, onBack, onFirstRow }: { s: MapStep; busy: boolean; onChange: (s: MapStep) => void; onGo: () => void; onBack: () => void; onFirstRow: () => void }) {
  const built = useMemo(() => buildRoster(s.table, s.mapping, s.touched, s), [s.table, s.mapping, s.touched, s.header, s.hidden, s.withHidden, s.carried, s.secret, s.replaced]);
  const header = s.table[s.header] ?? [];
  const conflict = verifyCodeConflict(s.mapping, header, s.secret);
  const width = useMemo(() => tableWidth(s.table), [s.table]);
  const columns = Array.from({ length: width }, (_, c) => ({ c, field: ROSTER_FIELDS.find((f) => s.mapping[f] === c) ?? null }));
  // 標題寫著驗證碼或密碼的欄（可能不只一欄）、選過驗證碼的欄，改成不匯入也不把內容顯示出來
  const secret = useMemo(() => [...secretColumns(header), ...s.secret], [header, s.secret]);
  const isSecret = (c: number) => secret.includes(c) || c === s.mapping.verifyCode || (s.masked.includes(c) && !ROSTER_FIELDS.some((f) => s.mapping[f] === c));

  const byLine = new Map<number, RowProblem[]>();
  for (const p of built.problems) if (p.line > 0) byLine.set(p.line, [...(byLine.get(p.line) ?? []), p]);
  const whole = built.problems.filter((p) => p.line === 0);
  const bad = [...byLine.keys()].slice(0, SHOW);
  const asks = [...new Set(built.notices.map((p) => p.line))];
  const linesOf = (kind: RowNotice['kind']) => [...new Set(built.notices.filter((p) => p.kind === kind).map((p) => p.line))];
  const [unshowable, replaced] = [linesOf('unshowable'), linesOf('replaced')];
  // 不匯入的列（隱藏的、欄名）就算先前改過也不列出來
  const out = new Set([...built.repeated, ...(s.withHidden ? [] : built.hidden)]);
  // 大小寫不同的標籤：比較少人用的那幾種寫法列出來，可以直接改
  const odd = built.tagCases.flatMap((forms) => forms.slice(1).flatMap((f) => f.lines));
  const lines = [...new Set([...(bad.length > 0 ? bad : built.lines.slice(0, PEEK)), ...bad.flatMap((l) => byLine.get(l)!.flatMap((p) => p.other ?? [])), ...asks.slice(0, SHOW), ...odd.slice(0, SHOW), ...s.touched, ...s.flagged])].filter((l) => !out.has(l)).sort((a, b) => a - b);
  const missing = ROSTER_FIELDS.filter((f) => f !== 'name' && f !== 'verifyCode' && s.mapping[f] === null).map((f) => ROSTER_FIELD_LABELS[f]);

  /** col：改的是哪一格（沒有就是整列不要）。改過的格子就不算是合併儲存格帶下來的 */
  const write = (line: number, cells: (row: string[]) => string[], keep: boolean, col?: number) => onChange({
    ...s, edited: true, carried: s.carried.filter((k) => k !== `${line}:${col}`), table: s.table.map((r, i) => (i === line - 1 ? cells(Array.from({ length: width }, (_, c) => r[c] ?? '')) : r)),
    touched: keep ? [...new Set([...s.touched, line])] : s.touched.filter((l) => l !== line),
    flagged: keep ? s.flagged : s.flagged.filter((l) => l !== line),
  });
  return (
    <>
      <p style={{ margin: 0 }}>「{s.fileName}」共 {built.rows.length} 人。每一欄是什麼，不對就改：</p>
      {s.header > 0 && (
        <div className="notice row" data-testid="header-row">
          <span>第 {s.header + 1} 列是欄名，上面的不匯入。</span>
          <button type="button" onClick={onFirstRow}>改用第 1 列</button>
        </div>
      )}
      {built.repeated.length > 0 && <p className="muted" style={{ margin: 0 }} data-testid="repeated-headers">第 {some(built.repeated)} 列也是欄名，沒有匯入。</p>}
      {built.hidden.length > 0 && (
        <div className="warn" style={{ margin: 0 }} data-testid="hidden-rows">
          <span>有 {built.hidden.length} 列在 Excel 是隱藏的{s.withHidden ? '' : '，沒有匯入'}。<Help label="隱藏的列說明">在 Excel 裡隱藏或篩選掉的列：第 {some(built.hidden)} 列。常見的是已經離職或不參加的人。</Help></span>
          <label className="check"><input type="checkbox" checked={s.withHidden} onChange={(e) => onChange({ ...s, edited: true, withHidden: e.target.checked })} />也要匯入</label>
        </div>
      )}
      {unshowable.length > 0 && (
        <p className="warn" style={{ margin: 0 }} data-testid="row-notices">
          第 {some(unshowable)} 列有顯示不出來的字，請確認。<Help label="顯示不出來的字說明">可能是造字或亂碼，大螢幕上會變成方框或空白。可以直接改成別的字；不改也能匯入。</Help>
        </p>
      )}
      {replaced.length > 0 && (
        <p className="warn" style={{ margin: 0 }} data-testid="replaced-chars">
          第 {some(replaced)} 列有舊系統的造字，可能變成別的字，請對照原檔確認。<Help label="舊系統造字說明">這個檔案是舊版 CSV（Big5）。公司自己造的字，在別的電腦上會變成另一個字，看起來正常但不是原本那個。不對就直接改；沒錯的話不用改，可以照常匯入。</Help>
        </p>
      )}
      {built.tagCases.length > 0 && (
        <p className="warn" style={{ margin: 0 }} data-testid="tag-cases">
          標籤大小寫不同，會當成不同的標籤：{built.tagCases.slice(0, 3).map((forms) => forms.map((f) => `「${f.form}」`).join('')).join('、')}{built.tagCases.length > 3 && ` …等 ${built.tagCases.length} 組`}。<Help label="標籤大小寫說明">抽獎條件比對標籤時，大小寫也要一樣。要當成同一個，就改成同一種寫法；不改也能匯入。{built.tagCases.slice(0, 3).flatMap((forms) => forms.slice(1).map((f) => `「${f.form}」在第 ${some(f.lines)} 列。`)).join('')}</Help>
        </p>
      )}
      {s.mapping.name === null && <p className="error" style={{ margin: 0 }}>請選擇「姓名」在哪一欄。</p>}
      {conflict && <p className="error" role="alert" data-testid="verify-conflict">{conflict}</p>}
      {!conflict && whole.map((p) => <p key={p.message} className="error" role="alert" style={{ margin: 0 }}>{p.message}</p>)}
      {s.mapping.name !== null && built.rows.length === 0 && !conflict && <p className="error" role="alert" style={{ margin: 0 }}>這個檔案裡沒有名單。</p>}
      <div data-testid={byLine.size > 0 ? 'row-problems' : undefined} className="stack">
        {byLine.size > 0 && <p className="warn" role="status" style={{ margin: 0 }}><strong>有 {built.problems.length - whole.length} 個問題，還沒有匯入任何資料。</strong>紅框的格子直接改{byLine.size > SHOW ? `；先列前 ${SHOW} 列，改好會接著出現` : ''}。</p>}
        {byLine.size === 0 && s.flagged.length > 0 && <p className="warn" role="status" style={{ margin: 0 }} data-testid="flagged-rows">第 {s.flagged.join('、')} 列上傳後分不出是誰（編號或「姓名＋驗證碼」重複）。改好或按「不要」，再上傳一次。</p>}
        {byLine.size === 0 && s.flagged.length === 0 && s.touched.length > 0 && <p className="notice" role="status" style={{ margin: 0 }}>都改好了。</p>}
        <div className="table-wrap" tabIndex={0} role="group" aria-label="檔案內容">
          <table className="sheet-edit">
            <thead><tr>
              <th scope="col">列</th>
              {columns.map(({ c, field }) => (
                <th key={c} scope="col" data-off={field ? undefined : true}>
                  <span>{header[c]?.slice(0, 20) || `${columnName(c)} 欄`}</span>
                  <select aria-label={`${columnName(c)} 欄是什麼`} value={field ?? ''} onChange={(e) => { const f = (e.target.value || null) as RosterField | null; onChange({ ...s, edited: true, mapping: setColumn(s.mapping, c, f), masked: f === 'verifyCode' ? [...s.masked, c] : s.masked }); }}>
                    <option value="">不匯入</option>
                    {ROSTER_FIELDS.map((f) => <option key={f} value={f}>{ROSTER_FIELD_LABELS[f]}</option>)}
                  </select>
                </th>
              ))}
              <th><span className="sr-only">刪除</span></th>
            </tr></thead>
            <tbody>
              {lines.map((line) => {
                const row = s.table[line - 1] ?? [];
                const why = byLine.get(line) ?? [];
                const all = why.some((p) => !p.field);
                return (
                  <Fragment key={line}>
                    <tr>
                      <th scope="row">{line}</th>
                      {columns.map(({ c, field }) => {
                        if (!field) return <td key={c} data-off="true">{isSecret(c) ? '' : (row[c] ?? '').slice(0, 40)}</td>;
                        const wrong = all || why.some((p) => p.field === field);
                        return (
                          <td key={c}>
                            <input data-cell={`${line}:${c}`} type={isSecret(c) ? 'password' : 'text'} autoComplete={isSecret(c) ? 'new-password' : 'off'} maxLength={300} value={row[c] ?? ''}
                              aria-label={`第 ${line} 列${ROSTER_FIELD_LABELS[field]}`} aria-invalid={wrong || undefined} aria-describedby={wrong ? `why-${line}` : undefined}
                              onChange={(e) => { const v = e.target.value; write(line, (r) => r.map((x, i) => (i === c ? v : x)), true, c); }} />
                          </td>
                        );
                      })}
                      <td><button type="button" aria-label={`第 ${line} 列不要匯入`} onClick={() => write(line, (r) => r.map(() => ''), false)}>不要</button></td>
                    </tr>
                    {why.length > 0 && <tr className="why"><td colSpan={width + 2}><span id={`why-${line}`}>{why.map((p) => (p.field && s.mapping[p.field] !== null
                      ? <button key={p.message} type="button" onClick={(e) => e.currentTarget.closest('table')!.querySelector<HTMLInputElement>(`[data-cell="${line}:${s.mapping[p.field!]}"]`)?.focus()}>第 {line} 列：{p.message}</button>
                      : <span key={p.message}>第 {line} 列：{p.message}</span>))}</span></td></tr>}
                    {built.notices.some((p) => p.line === line) && <tr className="why" data-ask="true"><td colSpan={width + 2}><span>{built.notices.filter((p) => p.line === line).map((p) => (
                      <button key={p.message} type="button" onClick={(e) => e.currentTarget.closest('table')!.querySelector<HTMLInputElement>(`[data-cell="${line}:${s.mapping[p.field!]}"]`)?.focus()}>第 {line} 列：{p.message}</button>))}</span></td></tr>}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      {missing.length > 0 && (
        <p className="muted" style={{ margin: 0 }} data-testid="unmapped-fields">
          這個檔案沒有：{missing.join('、')}。已經在名單上的人，這幾項會變成空白。
          <Help label="空白說明">身分類別會改成員工、抽獎資格改成「是」。不想改到，就先把這些欄位補進檔案。</Help>
        </p>
      )}
      {s.mapping.verifyCode !== null && <p className="muted" style={{ margin: 0 }}>驗證碼匯入後不會再顯示。<Help label="驗證碼說明">之後只看得到有沒有設。留空的人保留原本的；要拿掉請填「{VERIFY_CODE_CLEAR}」。</Help></p>}
      <div className="row">
        <button type="button" className="primary" disabled={busy || s.mapping.name === null || conflict !== null || built.rows.length === 0 || built.problems.length > 0} onClick={onGo}>上傳並預覽</button>
        <Help label="上傳說明">名單會先傳到伺服器暫存，和現在的名單比對給你看；按「確認匯入」之前不會改動名單，取消就會刪掉暫存的資料。</Help>
        <button type="button" disabled={busy} onClick={onBack}>選別的檔案</button>
      </div>
    </>
  );
}

function PreviewPane({ s, busy, onChoices, onRemove, onApply, onCancel, onFix, onRefresh }: {
  s: Extract<Step, { at: 'preview' }>; busy: boolean;
  onChoices: (c: Record<string, string>) => void; onRemove: (remove: boolean) => void;
  onApply: () => void; onCancel: () => void; onFix: () => void; onRefresh: () => void;
}) {
  const p = s.preview;
  const removed = s.remove === true ? p.removable : 0;
  const rosterAfter = p.currentTotal - p.walkIns + p.added - removed;
  const totalAfter = p.currentTotal + p.added - removed;
  // 和伺服器同一套規則：名單不超過上限；加上現場新增的人，全部不超過總上限（試用＝上限，開通後＝上限的 110%）
  const overLimit = rosterAfter > p.limit || totalAfter > p.totalLimit;
  const tooManyAsks = p.askTotal > p.ask.length;
  const taken = new Set(Object.values(s.choices));
  const needsRemoveChoice = p.removable > 0 && s.remove === null;
  const lineOf = (rowNo: number) => s.lines[rowNo - 1] ?? rowNo;
  // 不在檔案裡的人選了移除，就不算會撞到的
  const clashes = p.codeClashes.filter((c) => c.rows.length + c.kept + (s.remove === true ? 0 : c.removable) > 1);
  const winners = p.removableWinners ?? 0;
  const nothing = p.added === 0 && p.updated === 0 && removed === 0;

  return (
    <>
      <p style={{ margin: 0 }}>「{s.fileName}」共 {p.staged} 人。<strong>還沒有寫入名單</strong>，確認後才會套用：</p>
      <dl className="stats" data-testid="import-preview">
        <div><dt>新增</dt><dd data-testid="preview-added">{p.added}</dd></div>
        <div><dt>更新</dt><dd data-testid="preview-updated">{p.updated}</dd></div>
        <div><dt>沒有變動</dt><dd>{p.unchanged}</dd></div>
        <div><dt>檔案裡沒有的人</dt><dd data-testid="preview-removable">{p.removable}</dd></div>
      </dl>

      {s.hiddenOut > 0 && <p className="muted" style={{ margin: 0 }} data-testid="hidden-out">Excel 裡隱藏的 {s.hiddenOut} 列沒有匯入。</p>}

      {p.duplicates.length > 0 && (
        <div className="warn" role="alert">
          <strong>檔案裡有重複的員工編號，不能匯入：</strong>
          <ul className="problems">
            {p.duplicates.map((d) => <li key={d.employeeNo}>{d.employeeNo}：第 {d.rows.map(lineOf).join('、')} 列</li>)}
          </ul>
        </div>
      )}

      {clashes.length > 0 && (
        <div className="warn" role="alert" data-testid="code-clashes">
          <strong>這些人和別人同名、驗證碼也一樣，報到時分不出是誰，不能匯入：</strong>
          <ul className="problems">
            {clashes.map((c) => (
              <li key={c.rows[0]}>第 {c.rows.map(lineOf).join('、')} 列{c.kept + c.removable > 0 ? '，和名單上不在這個檔案裡的人' : ''}</li>
            ))}
          </ul>
          <p style={{ margin: 0 }}>{p.ask.length > 0 && '其實是同一個人的話，在下面選「同一人」就好；不是的話，'}請把驗證碼改成不一樣的。</p>
        </div>
      )}

      {p.removable > 0 && (
        <fieldset className="stack" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius)', margin: 0 }}>
          <legend>名單上有 {p.removable} 位先前匯入的人不在這個檔案裡</legend>
          {winners > 0 && (
            <p className="warn" style={{ margin: 0 }} data-testid="removable-winners">其中 {winners} 位已經得獎。<Help label="得獎的人說明">移除後，他的手機看不到得獎、也沒有領獎 QR。得獎清冊會留著，報到站用姓名還查得到。</Help></p>
          )}
          <p className="muted" style={{ margin: 0 }} data-testid="removable-names">{p.removableSample.map((n, i) => (i < winners ? `${n}（已得獎）` : n)).join('、')}{p.removable > p.removableSample.length ? ` …等 ${p.removable} 位` : ''}</p>
          <label className="check"><input type="radio" name="remove" disabled={busy} checked={s.remove === false} onChange={() => onRemove(false)} />留在名單上</label>
          <label className="check"><input type="radio" name="remove" disabled={busy} checked={s.remove === true} onChange={() => onRemove(true)} />從名單移除（他們的個人 QR 會失效）</label>
        </fieldset>
      )}
      {p.kept > 0 && <p className="muted" style={{ margin: 0 }}>另外有 {p.kept} 位是在後台或現場個別新增的，不在檔案裡，會留在名單上。</p>}

      {p.ask.length > 0 && (
        <div className="stack" data-testid="import-ask">
          <strong>這 {p.ask.length} 位和名單上的人同名，但對不出是不是同一個人：</strong>
          {p.ask.map((a) => (
            <label key={a.row}>第 {lineOf(a.row)} 列　{a.name}（{[a.employeeNo ? `編號 ${a.employeeNo}` : '沒有編號', CATEGORY_LABELS[a.category], a.department].filter(Boolean).join('・')}）
              <select
                value={a.chosen ?? ''}
                disabled={busy}
                onChange={(e) => {
                  const next = { ...s.choices };
                  if (e.target.value === '') delete next[String(a.row)]; else next[String(a.row)] = e.target.value;
                  onChoices(next);
                }}
              >
                <option value="">是另一個人（新增）</option>
                {a.candidates.map((c) => (
                  <option key={c.id} value={c.id} disabled={c.id !== a.chosen && taken.has(c.id)}>
                    和名單上這位是同一人：{describe(c)}{c.id !== a.chosen && taken.has(c.id) ? '（已經選給別列了）' : ''}
                  </option>
                ))}
              </select>
              {a.sameName > a.candidates.length && <span className="muted">名單上同名的有 {a.sameName} 位，這裡只列出 {a.candidates.length} 位。要對到其他人，請在檔案補上員工編號。</span>}
            </label>
          ))}
          <p className="muted" style={{ margin: 0 }}>選「同一人」會保留他原本的個人 QR。</p>
        </div>
      )}

      {tooManyAsks && (
        <div className="warn" role="alert" data-testid="too-many-asks">
          檔案裡有 {p.askTotal} 列和名單上的人同名、系統分不出是不是同一個人，太多了沒辦法逐一確認。請在檔案補上員工編號（或部門）後重新匯入。
        </div>
      )}
      {overLimit && (
        <div className="warn" role="alert" data-testid="over-limit" id="import-blocked">
          {p.trial
            ? `試用活動最多 ${p.limit} 人，匯入後會有 ${totalAfter} 人。請減少名單，或先開通活動。`
            : rosterAfter > p.limit
              ? `這場活動購買的人數是 ${p.limit} 人，匯入後名單會有 ${rosterAfter} 人。請減少名單；要提高上限，請與我們聯絡。`
              : `這場活動連同現場新增最多 ${p.totalLimit} 人，匯入後加上現場新增的 ${p.walkIns} 人會有 ${totalAfter} 人。請減少名單；要提高上限，請與我們聯絡。`}
        </div>
      )}
      {s.stale && <div className="warn" role="alert">預覽之後名單或選擇有變動，要重新預覽才能匯入。<button type="button" disabled={busy} onClick={onRefresh}>重新預覽</button></div>}

      <div className="row">
        <button type="button" className="primary" disabled={busy || s.stale || overLimit || tooManyAsks || needsRemoveChoice || p.duplicates.length > 0 || clashes.length > 0 || nothing} aria-describedby="import-hint" onClick={onApply}>確認匯入</button>
        {(p.duplicates.length > 0 || clashes.length > 0 || overLimit || tooManyAsks) && <button type="button" disabled={busy} onClick={onFix}>回表格改</button>}
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
      </div>
      <div id="import-hint">
        {needsRemoveChoice && <p className="muted" style={{ margin: 0 }}>請先選擇檔案裡沒有的那 {p.removable} 位要留著還是移除。</p>}
        {nothing && !needsRemoveChoice && <p className="muted" style={{ margin: 0 }}>這個檔案和現在的名單一樣，沒有東西要改。</p>}
      </div>
    </>
  );
}
