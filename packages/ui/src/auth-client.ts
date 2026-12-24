import { AuthClient, type GoTrueClientOptions } from '@supabase/auth-js';

export type { Session } from '@supabase/auth-js';

export interface AuthConfig { supabaseUrl: string; supabasePublishableKey: string }
/** 登入服務的連線。只有登入：資料一律走自己的 API，不帶用不到的資料庫、即時連線、檔案那幾塊。 */
export interface Supabase { auth: InstanceType<typeof AuthClient> }

/** 登入資料存在瀏覽器的哪一格。這個名字不能改：改了，已經登入的人全部要重新登入。 */
export const sessionKey = (url: string): string => `sb-${new URL(url).hostname.split('.')[0]}-auth-token`;

export function createAuth(cfg: AuthConfig, options: GoTrueClientOptions = {}): Supabase {
  return {
    auth: new AuthClient({
      url: `${cfg.supabaseUrl.replace(/\/+$/, '')}/auth/v1`,
      headers: { Authorization: `Bearer ${cfg.supabasePublishableKey}`, apikey: cfg.supabasePublishableKey },
      storageKey: sessionKey(cfg.supabaseUrl),
      autoRefreshToken: true, persistSession: true, detectSessionInUrl: true, flowType: 'implicit',
      ...options,
    }),
  };
}
