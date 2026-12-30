import { useOwnFont } from '@fafa/ui/company-font';
import type { PublicLook } from '@fafa/core/color';

/** 控台與舞台：用連線憑證讀公司字型 */
export function useLiveFont(eventId: string, look: PublicLook, getToken: () => Promise<string>): boolean {
  return useOwnFont(eventId, look.font === 'own' ? look.fontHash : null, readLiveFont(eventId, getToken));
}
export const readLiveFont = (eventId: string, getToken: () => Promise<string>) => async (hash: string): Promise<Response> => fetch(`/api/live/${eventId}/font`, {
  method: 'POST', headers: { authorization: `Room ${await getToken()}`, 'content-type': 'application/json' }, body: JSON.stringify({ hash }), signal: AbortSignal.timeout(300_000),
});
