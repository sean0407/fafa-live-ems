import type { PartyPhase, PartyView } from '@fafa/protocol';

export const PARTY_PHASE_LABELS: Record<PartyPhase, string> = {
  lobby: '還沒開始', ready: '預備倒數', open: '作答中', closing: '時間到，收答案中', closed: '已截止', reveal: '已公布', final: '贏家', ended: '已結束',
};
/** 分桌比分數的遊戲沒有「作答」，換一個說法 */
export const partyPhase = (kind: PartyView['kind'], phase: PartyPhase): string =>
  (kind === 'song' ? ({ open: '播放中', closing: '看誰最快', closed: '停下來了', reveal: '公布歌名', final: '名次' } as Partial<Record<PartyPhase, string>>)[phase] : kind === 'bingo' && phase === 'reveal' ? '開號中' : kind === 'shake' ? ({ open: '搖手機中', closing: '時間到，算次數中', final: '名次' } as Partial<Record<PartyPhase, string>>)[phase] : undefined) ?? PARTY_PHASE_LABELS[phase];
