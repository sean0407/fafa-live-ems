// 掃描進版控的檔案裡有沒有金鑰（AC-OPS-08）。找到就列出檔名與行號並失敗，不印出內容。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PATTERNS = [
  ['Supabase 秘密金鑰', /sb_secret_[A-Za-z0-9_-]{10,}/],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['私鑰', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Cloudflare 權杖', /CLOUDFLARE_[A-Z_]*(TOKEN|KEY)\s*[=:]\s*['"]?[A-Za-z0-9_-]{30,}/],
  ['AWS 金鑰', /\bAKIA[0-9A-Z]{16}\b/],
  ['Stripe 正式金鑰', /\b[sr]k_live_[A-Za-z0-9]{16,}/],
  ['Slack 權杖', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['GitHub 細部權杖', /\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ['Supabase 個人權杖', /\bsbp_[A-Za-z0-9]{30,}/],
  ['Anthropic 或 OpenAI 金鑰', /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['Google API 金鑰', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['age 私鑰（備份加密）', /\bAGE-SECRET-KEY-(PQ-)?1[A-Z0-9]{20,}/],
  ['連線字串裡的密碼', /postgres(?:ql)?:\/\/[^:\s/]+:(?!fafa_app_local_only@|postgres@)[^@\s]{6,}@/],
];
const SKIP = [/^package-lock\.json$/, /\.(png|jpg|jpeg|gif|webp|ico|woff2?)$/i];

// -z：檔名原樣輸出，中文檔名不會被轉成八進位而讀不到
const files = execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { encoding: 'utf8' })
  .split('\0')
  .filter((f) => f && !SKIP.some((re) => re.test(f)));

const hits = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    // 已刪除但還在索引裡的檔案可以略過，其他讀不到的要讓人知道
    if (e.code !== 'ENOENT') console.warn(`讀不到 ${file}：${e.code}`);
    continue;
  }
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of PATTERNS) if (re.test(line)) hits.push(`${file}:${i + 1} 疑似${name}`);
  });
}
if (hits.length) {
  console.error(`找到 ${hits.length} 處疑似金鑰：\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`金鑰掃描通過（${files.length} 個檔案）。`);
