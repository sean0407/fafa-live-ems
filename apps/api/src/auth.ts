import type { Env } from './env.js';

export interface AuthUser {
  id: string;
  email: string | null;
}

/** 登入服務最多等多久（毫秒） */
export const AUTH_TIMEOUT_MS = 5_000;

/** 登入服務暫時問不到（連不上、逾時、忙碌）：不知道憑證有沒有效，不能當成「沒登入」把人踢出去。 */
export class AuthUnavailable extends Error {
  override name = 'AuthUnavailable';
}

/**
 * 用 Supabase Auth 確認主辦的登入憑證。憑證無效回傳 null；登入服務自己出狀況時丟 AuthUnavailable，
 * 呼叫的人回 503，畫面會再試（控台、舞台不會因此斷開）。
 */
export async function getUser(env: Env, authorization: string | undefined): Promise<AuthUser | null> {
  if (!authorization?.startsWith('Bearer ')) return null;
  let res: Response;
  let u: { id?: string; email?: string } | null = null;
  try {
    res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { authorization, apikey: env.SUPABASE_PUBLISHABLE_KEY },
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    });
    if (res.ok) u = (await res.json()) as { id?: string; email?: string };
  } catch {
    throw new AuthUnavailable('登入服務沒有回應');
  }
  if (res.status === 408 || res.status === 429 || res.status >= 500) throw new AuthUnavailable(`登入服務回 ${res.status}`);
  return u?.id ? { id: u.id, email: u.email ?? null } : null;
}
