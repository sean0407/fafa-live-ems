import { inAppBrowser } from '@fafa/core';

/** 相機打不開的原因。reader：相機開了，但辨識 QR 的程式載不下來。 */
export type CameraProblem = 'in-app' | 'none' | 'denied' | 'busy' | 'unsupported' | 'reader' | 'other';

/** 瀏覽器丟出的錯誤是哪一種。各家瀏覽器用的名稱不同，舊名稱也認。 */
export function cameraProblem(error: unknown, userAgent: string): CameraProblem {
  if (inAppBrowser(userAgent)) return 'in-app';
  const name = (error as { name?: string } | null)?.name ?? '';
  if (/^(NotFoundError|DevicesNotFoundError|OverconstrainedError)$/.test(name)) return 'none';
  if (/^(NotAllowedError|PermissionDeniedError|SecurityError)$/.test(name)) return 'denied';
  if (/^(NotReadableError|TrackStartError|AbortError)$/.test(name)) return 'busy';
  if (name === 'CameraUnsupported') return 'unsupported';
  if (name === 'ReaderFailed') return 'reader';
  return 'other';
}

export const CAMERA_TEXT: Record<CameraProblem, string> = {
  'in-app': '從聊天軟體裡打開的網頁不能用相機。請從選單選「用其他瀏覽器開啟」，改用 Chrome 或手機原本的瀏覽器。',
  none: '這台裝置找不到相機。',
  denied: '瀏覽器沒有允許這個網頁使用相機。請按網址列旁邊的圖示，把相機改成「允許」，再按「再試一次」。',
  busy: '相機正被別的程式使用，或暫時沒有回應。請關掉視訊會議等程式，再按「再試一次」。',
  unsupported: '這個瀏覽器不能用相機。請改用 Chrome、Edge 或 Safari 的新版本。',
  reader: '相機可以用，但辨識 QR 的程式沒有載入。請確認網路，再按「再試一次」。',
  other: '相機打不開。請再試一次；還是不行就重新開啟瀏覽器。',
};
/** 在這台做什麼都不會好的：不放「再試一次」 */
export const CAMERA_FINAL: readonly CameraProblem[] = ['in-app', 'unsupported'];
