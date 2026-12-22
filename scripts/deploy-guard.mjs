// 部署保護（AC-OPS-03）：部署前問目標環境現在能不能部署。
// 有活動正在進行或 3 小時內要開始時拒絕，除非設定 FAFA_DEPLOY_CONFIRM 為下面的確認字串。
const CONFIRM = '我確認現在部署會中斷進行中的活動';
const target = process.env.FAFA_DEPLOY_URL;
if (!target) {
  console.error('請設定 FAFA_DEPLOY_URL（要部署的環境網址），例如測試環境的網址。');
  process.exit(1);
}

let result;
try {
  const res = await fetch(new URL('/api/ops/deploy-check', target), { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) {
    // 404 可能是第一次部署，也可能是網址錯或舊版還沒有這個端點（舊版上可能正在辦活動）。
    if (process.env.FAFA_DEPLOY_FIRST === '1') {
      console.warn('目標環境找不到檢查端點；已標示這是第一次部署，照樣部署。');
      process.exit(0);
    }
    console.error('目標環境找不到檢查端點（404），無法確認有沒有活動在進行，拒絕部署。\n確定是第一次部署，設定 FAFA_DEPLOY_FIRST=1 後再執行。');
    process.exit(1);
  }
  if (!res.ok) throw new Error(`檢查端點回應 ${res.status}`);
  result = await res.json();
} catch (e) {
  console.error(`無法確認目標環境的狀態（${e.message}），為了安全不部署。`);
  process.exit(1);
}

if (result.ok) {
  console.log('部署保護：目前沒有進行中或即將開始的活動，可以部署。');
  process.exit(0);
}
if (process.env.FAFA_DEPLOY_CONFIRM === CONFIRM) {
  console.warn(`部署保護：${result.reason}。已輸入確認字串，照樣部署。`);
  process.exit(0);
}
console.error(`部署保護：${result.reason}，拒絕部署。\n真的要部署，設定 FAFA_DEPLOY_CONFIRM="${CONFIRM}" 後再執行。`);
process.exit(1);
