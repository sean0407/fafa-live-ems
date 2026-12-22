// 部署保護（AC-OPS-03）：部署前問目標環境現在能不能部署。
// 有活動正在進行或 3 小時內要開始時拒絕，除非設定 FAFA_DEPLOY_CONFIRM 為下面的確認字串。
// 正式環境的部署直接呼叫 deployWindow，不接受這裡的環境變數（scripts/deploy-production.mjs）。
import { fileURLToPath } from 'node:url';

const CONFIRM = '我確認現在部署會中斷進行中的活動';

/**
 * 問目標環境現在能不能部署。每一種「問不到」都分開說，由呼叫的人決定怎麼辦：
 *   ok 可以部署、blocked 有活動、missing 沒有這個端點（404）、
 *   error 有東西回應但不對（狀態碼、格式不對，或太久沒回）、unreachable 完全連不到（網域還沒設定、拒絕連線）
 */
export async function deployWindow(target, fetcher = fetch) {
  let res;
  try {
    res = await fetcher(new URL('/api/ops/deploy-check', target), { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
  } catch (e) {
    return e.name === 'TimeoutError' || e.name === 'AbortError' ? { state: 'error', reason: '太久沒有回應' } : { state: 'unreachable', reason: e.message };
  }
  if (res.status === 404) return { state: 'missing' };
  if (res.status !== 200) return { state: 'error', reason: `檢查端點回應 ${res.status}` };
  const v = await res.json().catch(() => null);
  if (typeof v?.ok !== 'boolean' || !(v.reason === null || typeof v.reason === 'string')) return { state: 'error', reason: '檢查端點的回應格式不對' };
  return v.ok ? { state: 'ok' } : { state: 'blocked', reason: v.reason ?? '有活動' };
}

async function main() {
  const target = process.env.FAFA_DEPLOY_URL;
  if (!target) {
    console.error('請設定 FAFA_DEPLOY_URL（要部署的環境網址），例如測試環境的網址。');
    process.exit(1);
  }
  const { state, reason } = await deployWindow(target);
  if (state === 'missing') {
    // 404 可能是第一次部署，也可能是網址錯或舊版還沒有這個端點（舊版上可能正在辦活動）。
    if (process.env.FAFA_DEPLOY_FIRST === '1') {
      console.warn('目標環境找不到檢查端點；已標示這是第一次部署，照樣部署。');
      process.exit(0);
    }
    console.error('目標環境找不到檢查端點（404），無法確認有沒有活動在進行，拒絕部署。\n確定是第一次部署，設定 FAFA_DEPLOY_FIRST=1 後再執行。');
    process.exit(1);
  }
  if (state === 'error' || state === 'unreachable') {
    console.error(`無法確認目標環境的狀態（${reason}），為了安全不部署。`);
    process.exit(1);
  }
  if (state === 'ok') {
    console.log('部署保護：目前沒有進行中或即將開始的活動，可以部署。');
    process.exit(0);
  }
  if (process.env.FAFA_DEPLOY_CONFIRM === CONFIRM) {
    console.warn(`部署保護：${reason}。已輸入確認字串，照樣部署。`);
    process.exit(0);
  }
  console.error(`部署保護：${reason}，拒絕部署。\n真的要部署，設定 FAFA_DEPLOY_CONFIRM="${CONFIRM}" 後再執行。`);
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
