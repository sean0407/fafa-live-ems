import type { ConnectionStatus } from '@fafa/protocol/client';

export interface Lamp { k: 'ok' | 'wait' | 'warn' | 'bad'; text: string }

/** 控台頂端那一個狀態燈：正常是一句話，有問題時只說最要緊的那一件（AC-CON-04）。 */
export function lampOf(s: {
  fatal: boolean; status: ConnectionStatus; offline: boolean; holder: 'me' | 'other' | 'none' | null;
  /** 連著幾台舞台；null 是還不知道 */ stages: number | null; /** 舞台沒有聲音等 */ sound: string | null; /** 斷網備援存好了 */ ready: boolean;
}): Lamp {
  if (s.fatal) return { k: 'bad', text: '不能操作' };
  if (s.offline) return { k: 'warn', text: '離線進行中' };
  if (s.status === 'connecting') return { k: 'wait', text: '連線中' };
  if (s.status !== 'online') return { k: 'warn', text: s.status === 'closed' ? '已斷線' : '重新連線中' };
  if (s.holder === 'other') return { k: 'warn', text: '這台只能看' };
  if (s.holder === 'none') return { k: 'wait', text: '還沒開場' };
  if (s.holder === null) return { k: 'wait', text: '連線中' };
  if (s.stages === 0) return { k: 'warn', text: '大螢幕還沒連上' };
  if (s.sound) return { k: 'warn', text: '舞台沒有聲音' };
  if (!s.ready) return { k: 'wait', text: '斷網備援準備中' };
  return { k: 'ok', text: '一切正常' };
}
