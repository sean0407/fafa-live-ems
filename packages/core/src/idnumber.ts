/**
 * 身分證字號與居留證號的偵測（AC-PLT-11）。系統不收這些號碼：匯入時偵測到就擋下。
 * 規則與資料庫的 app.is_tw_id、app.contains_tw_id 相同（supabase/migrations/20261215000006）。
 *
 * 格式：1 個英文字＋9 碼。第二碼是 1、2（身分證）、8、9（新式居留證）或 A–D（舊式居留證），其餘是數字。
 * 最後一碼是檢查碼，所以隨便一個「英文字加九個數字」的員工編號有九成不會被誤判。
 */

// 英文字代表的數字：在這個字串裡的位置 + 10（A=10 … O=35）
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVXYWZIO';
const SHAPE = /^[A-Z](?:[1289]|[A-D])[0-9]{8}$/;

export function isTwId(input: string): boolean {
  const s = input.toUpperCase();
  if (!SHAPE.test(s)) return false;
  const n = LETTERS.indexOf(s[0]!) + 10;
  let total = Math.floor(n / 10) + (n % 10) * 9;
  const second = s[1]!;
  total += (/[A-D]/.test(second) ? (LETTERS.indexOf(second) + 10) % 10 : Number(second)) * 8;
  for (let i = 2; i <= 8; i++) total += Number(s[i]) * (8 - i + 1);
  total += Number(s[9]);
  return total % 10 === 0;
}

// 看不見的字元（零寬空白、軟連字號等）先拿掉；字與字中間最多容許 3 個空白、連字號、底線、句點或斜線。
const INVISIBLE = /[​-‏⁠﻿­]/g;
const SEP = '[\\s_./\\u2010-\\u2015-]{0,3}';
const EMBEDDED = new RegExp(`(?<![A-Z0-9])[A-Z]${SEP}(?:[1289]|[A-D])(?:${SEP}[0-9]){8}(?![A-Z0-9])`, 'g');

/**
 * 一段文字裡有沒有夾著身分證字號或居留證號（前後不再接英數字，避免誤判更長的編號）。
 * 中間夾著空白、連字號或看不見的字元也算：「A123 456789」「A123-456-789」都擋。
 */
export function containsTwId(input: string | null | undefined): boolean {
  if (!input || input.length < 10) return false;
  const s = input.normalize('NFKC').toUpperCase().replace(INVISIBLE, '');
  for (const m of s.matchAll(EMBEDDED)) {
    if (isTwId(m[0].replace(/[^A-Z0-9]/g, ''))) return true;
  }
  return false;
}
