import type { ConnectionStatus } from '@fafa/protocol/client';

export interface Lamp { k: 'ok' | 'wait' | 'warn' | 'bad'; text: string }

/** 控台頂端那一個狀態燈：正常是一句話，有問題時只說最要緊的那一件（AC-CON-04）。 */
export function lampOf(s: {
  fatal: boolean; status: ConnectionStatus; offline: boolean; holder: 'me' | 'other' | 'none' | null;
  /** 連著幾台舞台；null 是還不知道 */ stages: number | null; /** 這次連上過 */ met?: boolean; /** 舞台沒有聲音等 */ sound: string | null; /** 斷網備援存好了 */ ready: boolean;
  /** 沒有權限操作這場活動了 */ denied?: boolean; /** 問過伺服器，確認這台現在還是主控 */ confirmed?: boolean;
  /** 離線紀錄還沒補傳完，線上抽獎先鎖著 */ unsynced?: boolean; /** 大螢幕的畫面有問題（沒收到、放的不一樣、圖片載不到） */ screen?: string | null;
}): Lamp {
  if (s.fatal) return { k: 'bad', text: '不能操作' };
  if (s.denied) return { k: 'bad', text: '沒有操作權限' };
  if (s.offline) return { k: 'warn', text: '離線進行中' };
  if (s.status === 'connecting') return { k: 'wait', text: '連線中' };
  if (s.status !== 'online') return { k: 'warn', text: s.status === 'closed' ? '已斷線' : '重新連線中' };
  if (s.holder === 'other') return { k: 'warn', text: '這台只能看' };
  if (s.holder === 'none') return { k: 'wait', text: '還沒有主控' };
  if (s.holder === null) return { k: 'wait', text: '連線中' };
  if (s.confirmed === false) return { k: 'wait', text: '確認主控中' };
  if (s.unsynced) return { k: 'warn', text: '離線紀錄補傳中' };
  if (s.stages === 0) return { k: 'warn', text: s.met ? '大螢幕斷線了' : '大螢幕還沒連上' };
  if (s.screen) return { k: 'warn', text: s.screen };
  if (s.sound) return { k: 'warn', text: '舞台沒有聲音' };
  if (!s.ready) return { k: 'wait', text: '斷網備援準備中' };
  return { k: 'ok', text: '一切正常' };
}
