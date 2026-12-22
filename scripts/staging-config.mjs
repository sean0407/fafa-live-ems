// 測試環境的設定檔與部署用設定：讀取與檢查和正式環境共用（scripts/ops/env-config.mjs、scripts/ops/deploy.mjs）。
// 位置：FAFA_STAGING_CONFIG 指定的檔案，沒指定就是 ~/.config/fafa-live/staging.json；格式見 scripts/staging.example.json。
import { loadConfig, parseConfig } from './ops/env-config.mjs';
import { withHyperdrive } from './ops/deploy.mjs';

export { hyperdriveMatches } from './ops/deploy.mjs';
export const parseStaging = (raw) => parseConfig(raw, 'staging');
export const loadStaging = () => loadConfig('staging');
/** 部署用的 wrangler 設定：把 Hyperdrive 的佔位代號換成測試環境的。 */
export const stagingWranglerConfig = withHyperdrive;
