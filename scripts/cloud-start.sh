#!/usr/bin/env bash
# 雲端對話（Linux 容器）開始時在這個 repo 執行一次：bash scripts/cloud-start.sh
# 裝好開發與測試要用的東西，並啟動本機資料庫。可以重複執行，已經好的會略過。
# 全部用容器裡的假資料庫，不需要任何金鑰。Mac 不用這支，照 README。
set -uo pipefail
cd "$(dirname "$0")/.."

LOG=$(mktemp -d)
N=0
fail() { echo "✗ 停在：$1"; [ -n "${2:-}" ] && echo "  怎麼辦：$2"; exit 1; }
skip() { echo "・$1：已經好了，略過"; }
# run 步驟名稱 失敗時怎麼辦 指令…：執行一步，印出花幾秒；失敗時印最後 20 行並停下來
run() {
  local name=$1 hint=$2 from=$SECONDS log; shift 2
  N=$((N + 1)); log="$LOG/$N.log"
  echo "▶ $name"
  if ! "$@" >"$log" 2>&1; then tail -n 20 "$log"; echo "  完整記錄：$log"; fail "$name" "$hint"; fi
  echo "✓ $name（$((SECONDS - from)) 秒）"
}

[ "$(uname -s)" = Linux ] && [ "$(id -u)" = 0 ] || fail '檢查主機' '這支只給雲端的 Linux 容器（root）用；自己的電腦照 README 的「開發」。'
command -v node >/dev/null && command -v npm >/dev/null || fail '檢查 Node' '這台沒有 Node 或 npm。'
command -v google-chrome >/dev/null || fail '檢查 Chrome' '這台沒有 google-chrome，流程測試與版面檢查開不了瀏覽器。'

NET='多半是網路：看上面有沒有 403 或連不到的網址。可以再執行一次；還是不行就把網址回報給維護者，不要繞過。'

# 1. Docker：容器預設沒有開
start_docker() {
  setsid nohup dockerd >"$LOG/dockerd.log" 2>&1 </dev/null &
  for _ in $(seq 60); do docker info >/dev/null 2>&1 && return 0; sleep 1; done
  tail -n 20 "$LOG/dockerd.log"; return 1
}
if docker info >/dev/null 2>&1; then skip 'Docker'; else run '啟動 Docker' '看上面 dockerd 的錯誤。' start_docker; fi

# 2. 套件：package-lock.json 沒有變就不重裝
STAMP=node_modules/.cloud-start-lock
WANT=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ "$(cat "$STAMP" 2>/dev/null)" = "$WANT" ]; then skip 'npm 套件'; else
  run '安裝 npm 套件' "$NET" npm ci
  echo "$WANT" >"$STAMP"
fi

# 3. Supabase CLI：版本跟 GitHub Actions 用同一個，只寫在 test.yml
CLI=$(grep -oE 'supabase@[0-9.]+' .github/workflows/test.yml | head -n 1)
[ -n "$CLI" ] || fail '讀 Supabase CLI 版本' '.github/workflows/test.yml 裡找不到 supabase@版本。'
if [ "$(supabase --version 2>/dev/null)" = "${CLI#supabase@}" ]; then skip "Supabase CLI ${CLI#supabase@}"; else run "安裝 $CLI" "$NET" npm i -g "$CLI"; fi

# 4. 中文字型（沒有的話字型與版面檢查不準）與 age（備份還原的測試用）
apt_install() { apt-get update -qq && apt-get install -y -qq fonts-noto-cjk age; }
if dpkg -s fonts-noto-cjk age >/dev/null 2>&1; then skip '中文字型與 age'; else run '安裝中文字型與 age' "$NET" apt_install; fi

# 5. 本機資料庫：先把 556xx 留給它，免得被別的連線占走（和 test.yml 一樣）
sysctl -qw net.ipv4.ip_local_reserved_ports=55620-55639 || fail '保留連接埠 55620-55639'
if supabase status -o json >/dev/null 2>&1; then
  skip '本機資料庫'
  # 換分支或拉了新程式之後，補上還沒套用的資料庫變更（只動這台的本機資料庫）
  run '補上新的資料庫變更' '這個分支的變更和本機資料庫接不起來；裡面只有假資料，可以執行 npm run db:reset 重建。' supabase migration up --local
else
  run '啟動本機資料庫（第一次約 1 分鐘）' "$NET" npm run db:start
fi

echo "好了（共 $SECONDS 秒）。啟動網站：npm run dev，再打開 http://localhost:8787/app/"
