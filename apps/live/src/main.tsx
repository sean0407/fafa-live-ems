import '@fafa/ui/base.css';
import '@fafa/ui/fonts.css';
import '@fafa/ui/stage.css';
import '@fafa/ui/stage-scenes.css';
import './live.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Console } from './Console';
import { Stage } from './Stage';
import { Station } from './Station';
import { startPwa, UpdateBar } from './pwa';
import { startReports } from './report';
import { sweepLocal } from './offline-store';
import { sweepStations } from './station-store';

const m = /^\/live\/(console|stage)\/([0-9a-f-]{36})\/?$/.exec(location.pathname);
// 報到站用活動代碼（工作人員沒有帳號，連結裡不放內部編號）
const station = /^\/live\/station\/([a-z0-9]{6,12})\/?$/.exec(location.pathname)?.[1];

function App() {
  if (station) return <Station eventCode={station} />;
  if (!m) return <main className="page"><p>網址不正確，請從後台開啟控台。</p></main>;
  return m[1] === 'console' ? <Console eventId={m[2]!} /> : <Stage eventId={m[2]!} />;
}

startReports();
startPwa();
// 每個現場頁面開啟時都清一次過期的離線名單（不是只有控台）：活動過後有人只開舞台或報到站，名單也不會一直留在這台電腦
void sweepLocal().catch(() => undefined);
void sweepStations().catch(() => undefined);
createRoot(document.getElementById('root')!).render(<StrictMode><UpdateBar /><App /></StrictMode>);
