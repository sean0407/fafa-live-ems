-- 只在本機 `supabase db reset` / `supabase start` 時執行，不會套用到測試或正式環境。
-- 讓應用程式角色在本機可以登入（scripts/dev-env.mjs 與測試用這組密碼）。
alter role fafa_app with login password 'fafa_app_local_only';
