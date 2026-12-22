import type { Env } from './env.js';

export interface AuthUser {
  id: string;
  email: string | null;
}

/** 用 Supabase Auth 確認主辦的登入憑證。無效回傳 null。 */
export async function getUser(env: Env, authorization: string | undefined): Promise<AuthUser | null> {
  if (!authorization?.startsWith('Bearer ')) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { authorization, apikey: env.SUPABASE_PUBLISHABLE_KEY },
  });
  if (!res.ok) return null;
  const u = (await res.json()) as { id?: string; email?: string };
  return u.id ? { id: u.id, email: u.email ?? null } : null;
}
