/** 字多（或行多）時字小一點：每行至少算 30 個字的高度。 */
export const rulesSize = (lines: string[]): 'm' | 's' | undefined => {
  const load = lines.reduce((n, l) => n + Math.max(30, [...l].length), 0);
  return load > 260 ? 's' : load > 170 ? 'm' : undefined;
};

/** 抽獎規則：依活動設定自動產生（要不要在場、能不能重複中獎、怎麼領獎），主辦可以改文字。 */
export function StageRules({ lines }: { lines: string[] | null }) {
  return (
    <div className="stage-panel rules" data-testid="stage-rules">
      <div className="stage-card" data-band="規則" data-stub="none">
        <div className="card-body rules-body">
          {/* 字多時收起大標題（刊頭已經寫「規則」），把空間留給規則 */}
          {(!lines || rulesSize(lines) !== 's') && <p className="stage-title" data-size={lines && rulesSize(lines) ? 'l' : 'm'}>抽獎規則</p>}
          {lines && (
            <ol className="rules-list" data-testid="rules-list" data-n={lines.length} data-size={rulesSize(lines)}>
              {lines.map((l, i) => <li key={i}>{l}</li>)}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
}
