// 剛還原的資料庫能不能用：狀態記在那個資料庫自己裡面，部署與撤回的工具會查。
//
//   loading    還原做到一半（或失敗後連狀態都來不及改）：不能用，要重建
//   failed     還原失敗：不能用，要重建
//   review     資料回來了，還有事情要人確認：不能部署
//   confirmed  人確認過了：可以用 --after-restore 部署一次，把網站接過來
//   deploying  有一個部署程序拿到了這一次的資格，正在做，或結果不明：別的程序不能再拿
//   deployed   網站接過來了，讀回都正常：之後照平常的關卡
//
// 放在獨立的 fafa_restore，由還原工具自己建，不寫成 migration：migration 做到一半失敗時也要標得了，
// 那時 migration 建的表可能還不存在；平常的資料庫也不會多一張用不到的表。
import { randomUUID } from 'node:crypto';
import { plainError } from './io.mjs';

export async function restoreState(query) {
  const [{ ok }] = await query("select to_regclass('fafa_restore.state') is not null as ok");
  if (!ok) return null;
  const [s] = await query('select status, todo, detail, claim, claim_commit, floor(extract(epoch from now() - claimed_at) / 60)::int as claim_minutes from fafa_restore.state');
  return s ?? { status: 'loading', todo: [], detail: {}, claim: null, claim_commit: null, claim_minutes: null };
}

/** 動手之前先標成「做到一半」，而且馬上存檔：之後不管在哪裡斷掉，這個資料庫都不會被當成好的。 */
export async function beginRestore(query) {
  await query('begin');
  try {
    await query('create schema fafa_restore');
    await query(`create table fafa_restore.state (
      only_one boolean primary key default true check (only_one),
      status text not null check (status in ('loading', 'failed', 'review', 'confirmed', 'deploying', 'deployed')),
      todo jsonb not null default '[]', detail jsonb not null default '{}',
      claim uuid, claim_commit text, claimed_at timestamptz,
      started_at timestamptz not null default now(), loaded_at timestamptz, confirmed_at timestamptz, deployed_at timestamptz,
      check ((status = 'deploying') <= (claim is not null)))`);
    await query('revoke all on schema fafa_restore from public');
    await query("insert into fafa_restore.state (status) values ('loading')");
    await query('commit');
  } catch (e) {
    await query('rollback').catch(() => undefined);
    throw new Error(`沒辦法在目標資料庫記下還原狀態，什麼都沒做。${plainError(e)}`);
  }
}
export const failRestore = (query) => query("update fafa_restore.state set status = 'failed' where status = 'loading'");

/** 每一次改狀態都要剛好改到一筆：零筆代表狀態已經不是原本以為的樣子，一律當失敗 */
async function exactlyOne(rows, why) {
  if ((await rows).length !== 1) throw new Error(why);
}
/** 和資料在同一筆交易裡改：資料提交了，狀態才會變成「等人確認」 */
export const finishRestore = (query, todo, detail) => exactlyOne(
  query("update fafa_restore.state set status = 'review', loaded_at = now(), todo = $1::jsonb, detail = $2::jsonb where status = 'loading' returning status", [JSON.stringify(todo), JSON.stringify(detail)]),
  '還原狀態在途中被改過，停止。');
export const confirmRestore = (query) => exactlyOne(
  query("update fafa_restore.state set status = 'confirmed', confirmed_at = now() where status = 'review' returning status"),
  '狀態剛剛被改過，沒有確認成功，請重新執行。');

/**
 * 還原後的第一次部署：先拿到資格才動手，同時跑兩個只有一個拿得到。回傳這一次的識別，之後每一步都要對得上。
 * takeover：上一次沒做完，由人確認過沒有別的部署在進行；要接的那一次的識別也要對得上，兩個人同時接手只有一個成功。
 */
export async function claimDeploy(query, commit, takeover = null) {
  const claim = randomUUID();
  await exactlyOne(
    query(`update fafa_restore.state set status = 'deploying', claim = $1, claim_commit = $2, claimed_at = now()
      where ${takeover === null ? "status = 'confirmed' and $3::uuid is null" : "status = 'deploying' and claim = $3::uuid"} returning status`, [claim, commit, takeover]),
    '沒有拿到這一次的部署資格：可能有另一個部署剛開始。什麼都沒做。');
  return claim;
}
/** 真的要換掉線上程式之前，再確認資格還是自己的（中間可能被別人接手） */
export const holdsClaim = (query, claim) => exactlyOne(
  query("select status from fafa_restore.state where status = 'deploying' and claim = $1", [claim]),
  '這一次的部署資格已經被別人接手，停止。');
export const finishDeploy = (query, claim) => exactlyOne(
  query("update fafa_restore.state set status = 'deployed', deployed_at = now() where status = 'deploying' and claim = $1 returning status", [claim]),
  '這一次的部署資格已經被別人接手。');

const BROKEN = '這個資料庫的還原沒有成功，不能使用。請刪掉它、重建一個空的再還原。';

/** 備份與刪除清單：還原到一半或還沒確認的資料庫不能當來源，不然備份會蓋掉「還沒確認」這件事。 */
export function assertSettled(state) {
  if (state?.status === 'review') throw new Error('這個資料庫剛還原、還沒確認完，先不要拿它備份。請先處理完並執行 npm run db:restore-confirm。');
  if (state && !['confirmed', 'deploying', 'deployed'].includes(state.status)) throw new Error(BROKEN);
}

/**
 * 部署與撤回之前都要過這一關。
 * afterRestore：這次就是要把網站接到剛還原好的資料庫。takeover：上一次沒做完，由人接手。
 */
export function assertUsable(state, { afterRestore = false, takeover = false } = {}) {
  if (!state) {
    if (afterRestore) throw new Error('這個資料庫不是還原出來的，請拿掉 --after-restore。');
    return;
  }
  const { status } = state;
  if (status === 'review') throw new Error(`這個資料庫剛還原，還有 ${state.todo.length} 件事等人確認。處理完再執行 npm run db:restore-confirm。`);
  if (status === 'confirmed') {
    if (!afterRestore) throw new Error('這個資料庫剛還原、還沒接上網站。第一次部署要加 --after-restore。');
    if (takeover) throw new Error('沒有做到一半的部署可以接手，請拿掉 --takeover。');
    return;
  }
  if (status === 'deploying') {
    if (!takeover) throw new Error(`還原後的第一次部署在 ${state.claim_minutes} 分鐘前開始（commit ${state.claim_commit?.slice(0, 7)}），還在進行，或做到一半結果不明。確定沒有別的部署在跑，再加 --after-restore --takeover 接手。`);
    return;
  }
  if (status === 'deployed') {
    if (afterRestore) throw new Error('還原之後已經部署過，請拿掉 --after-restore，照平常的關卡部署。');
    return;
  }
  throw new Error(BROKEN);
}
