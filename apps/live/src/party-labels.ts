import type { PartyPhase } from '@fafa/protocol';

export const PARTY_PHASE_LABELS: Record<PartyPhase, string> = {
  lobby: '還沒開始', ready: '預備倒數', open: '作答中', closing: '時間到，收答案中', closed: '已截止', reveal: '已公布', final: '贏家', ended: '已結束',
};
