import { useRef, useState } from 'react';
import {
  buildRoster, CATEGORY_LABELS, columnName, decodeText, findIdNumberColumns, guessMapping, parseCsv,
  MAX_FILE_BYTES, ROSTER_BATCH, ROSTER_FIELDS, ROSTER_FIELD_LABELS, ROSTER_TEMPLATE, TABLE_FILE_MESSAGES, TableFileError, tableFileMessage, VERIFY_CODE_CLEAR, verifyCodeConflict,
  type Category, type Mapping, type RosterField, type RosterRow, type RowProblem, type Table,
} from '@fafa/core';
import { api, ApiError } from './supabase';
import { useAsync } from './hooks';


interface Candidate { id: string; employeeNo: string | null; department: string | null; category: Category; table: string | null }
interface Ask { row: number; name: string; employeeNo: string | null; department: string | null; category: Category; chosen: string | null; candidates: Candidate[]; sameName: number }
interface Preview {
  rosterVersion: number; staged: number; expected: number;
  duplicates: { employeeNo: string; rows: number[] }[];
  /** 匯入後姓名和驗證碼都一樣的人：檔案裡的列、會留在名單上的人數、要不要移除還沒決定的人數 */
  codeClashes: { rows: number[]; kept: number; removable: number }[];
  added: number; updated: number; unchanged: number; removable: number; removableSample: string[]; kept: number;
  ask: Ask[]; askTotal: number; trial: boolean; limit: number; totalLimit: number; currentTotal: number; walkIns: number;
}
interface Summary { added: number; updated: number; removed: number; total: number }

type Step =
  | { at: 'pick' }
  | { at: 'blocked'; fileName: string; columns: string[] }
  | { at: 'map'; fileName: string; table: Table; mapping: Mapping; problems: RowProblem[] | null }
  | { at: 'uploading'; fileName: string; sent: number; total: number }
  | { at: 'preview'; fileName: string; batch: string; rows: RosterRow[]; lines: number[]; preview: Preview; choices: Record<string, string>; remove: boolean | null; stale: boolean };

/** 把選到的檔案讀成表格。檔案只在這台電腦上解析，還沒送出去。 */
export async function readTable(file: File): Promise<Table> {
  if (file.size > MAX_FILE_BYTES) throw new TableFileError('too_large');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const { readXlsx } = await import('@fafa/core/xlsx');
    return readXlsx(bytes);
  }
  // 舊版 .xls 或加了密碼的檔案（開頭是 D0 CF）
  if ((bytes[0] === 0xd0 && bytes[1] === 0xcf) || /\.xlsx?$/i.test(file.name)) throw new TableFileError('old_or_locked');
  return parseCsv(decodeText(bytes).text);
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

  function reset() {
    setStep({ at: 'pick' });
    setFileError('');
    if (input.current) input.current.value = '';
  }

  function pick(file: File | undefined) {
    if (!file) return;
    setFileError('');
    void run(async () => {
      let table: Table;
      try {
        table = await readTable(file);
      } catch (e) {
        setFileError(e instanceof TableFileError ? tableFileMessage(e) : TABLE_FILE_MESSAGES.not_xlsx);
        return;
      }
      if (table.length < 2) { setFileError('這個檔案裡沒有名單。第一列要是標題，第二列開始才是人。'); return; }
      const idColumns = findIdNumberColumns(table);
      if (idColumns.length > 0) { setStep({ at: 'blocked', fileName: file.name, columns: idColumns.map((c) => c.label) }); return; }
      setStep({ at: 'map', fileName: file.name, table, mapping: guessMapping(table[0] ?? []), problems: null });
    });
  }

  function check(s: Extract<Step, { at: 'map' }>) {
    if (verifyCodeConflict(s.mapping)) return; // 畫面上已經說明，按鈕也按不下去
    const built = buildRoster(s.table, s.mapping);
    if (built.rows.length === 0) { setStep({ ...s, problems: [{ line: 0, message: '這個檔案裡沒有名單。請確認「姓名」那一欄有填資料，再重新選擇檔案。' }] }); return; }
    if (built.problems.length > 0) { setStep({ ...s, problems: built.problems }); return; }
    void run(async () => {
      setStep({ at: 'uploading', fileName: s.fileName, sent: 0, total: built.rows.length });
      try {
        const { batch } = await api<{ batch: string }>(`/events/${eventId}/imports`, { method: 'POST', body: JSON.stringify({ fileName: s.fileName, rows: built.rows.length }) });
        for (let i = 0; i < built.rows.length; i += ROSTER_BATCH) {
          await api(`/events/${eventId}/imports/${batch}/rows`, { method: 'PUT', body: JSON.stringify({ rows: built.rows.slice(i, i + ROSTER_BATCH) }) });
          setStep({ at: 'uploading', fileName: s.fileName, sent: Math.min(i + ROSTER_BATCH, built.rows.length), total: built.rows.length });
        }
        const { preview } = await api<{ preview: Preview }>(`/events/${eventId}/imports/${batch}/preview`, { method: 'POST', body: JSON.stringify({ choices: {} }) });
        setStep({ at: 'preview', fileName: s.fileName, batch, rows: built.rows, lines: built.lines, preview, choices: {}, remove: null, stale: false });
      } catch (e) {
        setStep({ ...s, problems: null });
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

  function cancel(s: Extract<Step, { at: 'preview' }>) {
    void run(async () => {
      await api(`/events/${eventId}/imports/${s.batch}`, { method: 'DELETE' }).catch(() => undefined);
      reset();
    });
  }

  return (
    <section className="card stack" data-testid="roster-import">
      <h2 style={{ margin: 0 }}>匯入名單</h2>
      {step.at === 'pick' && (
        <>
          <p className="muted" style={{ margin: 0 }}>
            用 Excel（.xlsx）或 CSV 檔一次匯入。第一列是標題。請不要放身分證字號。
          </p>
          <div className="row">
            <button type="button" onClick={() => void run(downloadTemplate)}>下載名單範本</button>
          </div>
          <label>選擇名單檔案
            <input ref={input} type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
          </label>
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

      {step.at === 'map' && (
        <>
          <p style={{ margin: 0 }}>「{step.fileName}」共 {step.table.length - 1} 列。請確認每個欄位對到檔案的哪一欄：</p>
          <div className="fields">
            {ROSTER_FIELDS.map((f: RosterField) => (
              <label key={f}>{ROSTER_FIELD_LABELS[f]}{f === 'name' ? '（必填）' : ''}
                <select
                  aria-label={`${ROSTER_FIELD_LABELS[f]}在哪一欄`}
                  value={step.mapping[f] ?? ''}
                  onChange={(e) => setStep({ ...step, problems: null, mapping: { ...step.mapping, [f]: e.target.value === '' ? null : Number(e.target.value) } })}
                >
                  <option value="">（不匯入）</option>
                  {(step.table[0] ?? []).map((h, i) => (
                    <option key={i} value={i}>{columnName(i)} 欄{h ? `：${h.slice(0, 20)}` : ''}</option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          {step.mapping.name === null && <p className="error">請選擇「姓名」在哪一欄。</p>}
          {verifyCodeConflict(step.mapping) && <p className="error" role="alert" data-testid="verify-conflict">{verifyCodeConflict(step.mapping)}</p>}
          {(() => {
            // 檔案是最新的名單：沒對應到的欄位，重新匯入時名單上已經有的人那一欄會被清空（抽獎資格、身分類別回到預設）。
            // 驗證碼例外：沒有這一欄就保留原本的
            const missing = ROSTER_FIELDS.filter((f) => f !== 'name' && f !== 'verifyCode' && step.mapping[f] === null).map((f) => ROSTER_FIELD_LABELS[f]);
            return missing.length > 0 && (
              <p className="muted" style={{ margin: 0 }} data-testid="unmapped-fields">
                這個檔案沒有：{missing.join('、')}。名單上已經有的人如果在這個檔案裡，這幾項會改成空白（身分類別改成員工、抽獎資格改成「是」）；不想改到就先把這些欄位補進檔案。
              </p>
            );
          })()}
          {step.mapping.verifyCode !== null && (
            <p className="muted" style={{ margin: 0 }}>驗證碼匯入後不會再顯示，只看得到有沒有設。留空的人保留原本的；要拿掉請填「{VERIFY_CODE_CLEAR}」。</p>
          )}
          {step.problems && (
            <div className="warn" role="alert" data-testid="row-problems">
              <strong>有 {step.problems.length} 個問題，還沒有匯入任何資料。</strong>請在檔案裡修正後重新選擇檔案。
              <ul className="problems">
                {step.problems.slice(0, 100).map((p, i) => <li key={i}>{p.line > 0 ? `第 ${p.line} 列：` : ''}{p.message}</li>)}
              </ul>
              {step.problems.length > 100 && <p style={{ margin: 0 }}>只列出前 100 個。</p>}
            </div>
          )}
          <p className="muted" style={{ margin: 0 }}>
            按下「上傳並預覽」後，名單會先傳到伺服器暫存，和現在的名單比對出差異給你看；在你按「確認匯入」之前不會改動名單，取消就會刪掉暫存的資料。
          </p>
          <div className="row">
            <button type="button" className="primary" disabled={busy || step.mapping.name === null || verifyCodeConflict(step.mapping) !== null} onClick={() => check(step)}>上傳並預覽</button>
            <button type="button" disabled={busy} onClick={reset}>選別的檔案</button>
          </div>
        </>
      )}

      {step.at === 'uploading' && (
        <>
          <p style={{ margin: 0 }} role="status">正在上傳「{step.fileName}」… {step.sent} / {step.total} 列</p>
          <progress value={step.sent} max={step.total} aria-label="上傳進度" />
        </>
      )}

      {step.at === 'preview' && <PreviewPane s={step} busy={busy} onChoices={(c) => rePreview(step, c)} onRemove={(remove) => setStep({ ...step, remove })} onApply={() => apply(step)} onCancel={() => cancel(step)} onRefresh={() => rePreview(step, step.choices)} />}

      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function PreviewPane({ s, busy, onChoices, onRemove, onApply, onCancel, onRefresh }: {
  s: Extract<Step, { at: 'preview' }>; busy: boolean;
  onChoices: (c: Record<string, string>) => void; onRemove: (remove: boolean) => void;
  onApply: () => void; onCancel: () => void; onRefresh: () => void;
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
          <p style={{ margin: 0 }}>{p.ask.length > 0 && '其實是同一個人的話，在下面選「同一人」就好；不是的話，'}請在檔案裡把驗證碼改成不一樣的，再重新選擇檔案。</p>
        </div>
      )}

      {p.removable > 0 && (
        <fieldset className="stack" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius)', margin: 0 }}>
          <legend>名單上有 {p.removable} 位先前匯入的人不在這個檔案裡</legend>
          <p className="muted" style={{ margin: 0 }}>{p.removableSample.join('、')}{p.removable > p.removableSample.length ? ` …等 ${p.removable} 位` : ''}</p>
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
              ? `這場活動購買的人數是 ${p.limit} 人，匯入後名單會有 ${rosterAfter} 人。請減少名單，或升級人數級距。`
              : `這場活動連同現場新增最多 ${p.totalLimit} 人，匯入後加上現場新增的 ${p.walkIns} 人會有 ${totalAfter} 人。請減少名單，或升級人數級距。`}
        </div>
      )}
      {s.stale && <div className="warn" role="alert">預覽之後名單或選擇有變動，要重新預覽才能匯入。<button type="button" disabled={busy} onClick={onRefresh}>重新預覽</button></div>}

      <div className="row">
        <button type="button" className="primary" disabled={busy || s.stale || overLimit || tooManyAsks || needsRemoveChoice || p.duplicates.length > 0 || clashes.length > 0 || nothing} aria-describedby="import-hint" onClick={onApply}>確認匯入</button>
        <button type="button" disabled={busy} onClick={onCancel}>取消</button>
      </div>
      <div id="import-hint">
        {needsRemoveChoice && <p className="muted" style={{ margin: 0 }}>請先選擇檔案裡沒有的那 {p.removable} 位要留著還是移除。</p>}
        {nothing && !needsRemoveChoice && <p className="muted" style={{ margin: 0 }}>這個檔案和現在的名單一樣，沒有東西要改。</p>}
      </div>
    </>
  );
}
