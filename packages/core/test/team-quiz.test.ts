import { describe, expect, it } from 'vitest';
import { applyTeamCommand, checkTeams, newTeamFlow, rankTeams, teamPrimaryAction, teamTotals, TEAM_POINTS, type TeamCommand, type TeamFlow } from '../src/team-quiz';

const pts = (idx: number) => (idx === 1 ? TEAM_POINTS.double : TEAM_POINTS.standard);
const run = (f: TeamFlow, c: TeamCommand) => {
  const n = applyTeamCommand(f, c, f.step, pts);
  if (typeof n === 'string') throw new Error(n);
  return n;
};

describe('舞台模式的流程（AC-QUZ-08）', () => {
  it('出題 → 公布答案 → 勾選答對的隊伍計分 → 下一題 … → 總成績 → 結束', () => {
    let f = newTeamFlow(2, ['第 1 桌', '第 2 桌', '第 3 桌']);
    const labels: string[] = [];
    labels.push(teamPrimaryAction(f)!.label);
    f = run(f, { cmd: 'next' });
    expect(f).toMatchObject({ phase: 'question', idx: 0 });
    labels.push(teamPrimaryAction(f)!.label);
    f = run(f, { cmd: 'next' });
    expect(f.phase).toBe('answer');
    labels.push(teamPrimaryAction(f)!.label);
    f = run(f, { cmd: 'score', correct: [0, 2] });
    expect(f).toMatchObject({ phase: 'scores', points: [[10, 0, 10], null], correct: [[0, 2], null] });
    labels.push(teamPrimaryAction(f)!.label);
    f = run(run(run(f, { cmd: 'next' }), { cmd: 'next' }), { cmd: 'score', correct: [1] });
    expect(teamTotals(f)).toEqual([10, 20, 10]);
    labels.push(teamPrimaryAction(f)!.label);
    f = run(f, { cmd: 'next' });
    expect(f.phase).toBe('final');
    labels.push(teamPrimaryAction(f)!.label);
    f = run(f, { cmd: 'next' });
    expect(f.phase).toBe('ended');
    expect(labels).toEqual(['出第 1 題', '公布答案', '計分', '出第 2 題', '看總成績', '結束問答']);
  });

  it('AC-GAM-07 支援前線：出題後直接計分，沒有公布答案；記下出題時間給倒數用，計分後拿掉', () => {
    let f = newTeamFlow(2, ['第 1 桌', '第 2 桌'], true);
    const go = (c: TeamCommand, now: number) => { const n = applyTeamCommand(f, c, f.step, pts, now); if (typeof n === 'string') return n; f = n; return null; };
    expect(go({ cmd: 'next' }, 1000)).toBeNull();
    expect(f).toMatchObject({ phase: 'question', idx: 0, at: 1000 });
    expect(teamPrimaryAction(f, true, '項')).toEqual({ cmd: 'score', label: '計分' });
    expect(go({ cmd: 'next' }, 1500)).toBe('bad_state');
    // 還在倒數時加減分，時間不能重算
    expect(go({ cmd: 'adjust', team: 0, delta: 5 }, 1800)).toBeNull();
    expect(f.at).toBe(1000);
    expect(go({ cmd: 'score', correct: [1] }, 2000)).toBeNull();
    expect(f.at).toBeUndefined();
    expect(teamPrimaryAction(f, true, '項')!.label).toBe('出第 2 項');
    expect(go({ cmd: 'next' }, 3000)).toBeNull();
    expect(f).toMatchObject({ phase: 'question', idx: 1, at: 3000 });
    go({ cmd: 'score', correct: [0] }, 3500); go({ cmd: 'next' }, 3600);
    expect(f.phase).toBe('final');
    expect(teamPrimaryAction(f, true)!.label).toBe('結束這一場');
    expect(teamTotals(f)).toEqual([25, 10]);
  });

  it('公布答案之後要先計分才能下一題；沒有隊伍答對也要計分一次', () => {
    let f = run(run(newTeamFlow(2, ['A', 'B']), { cmd: 'next' }), { cmd: 'next' });
    expect(applyTeamCommand(f, { cmd: 'next' }, f.step, pts)).toBe('bad_state');
    f = run(f, { cmd: 'score', correct: [] });
    expect(f.points[0]).toEqual([0, 0]);
  });

  it('分數板上可以改這一題的勾選（重新計分，不會重複加分）', () => {
    let f = run(run(run(newTeamFlow(1, ['A', 'B']), { cmd: 'next' }), { cmd: 'next' }), { cmd: 'score', correct: [0] });
    f = run(f, { cmd: 'score', correct: [1] });
    expect(teamTotals(f)).toEqual([0, 10]);
  });

  it('加減分：累計在每隊，總分跟著變；超過上限、0 分、不存在的隊伍都不收', () => {
    let f = run(newTeamFlow(2, ['A', 'B']), { cmd: 'next' });
    f = run(f, { cmd: 'adjust', team: 1, delta: 5 });
    f = run(f, { cmd: 'adjust', team: 1, delta: -10 });
    expect(teamTotals(f)).toEqual([0, -5]);
    expect(applyTeamCommand(f, { cmd: 'adjust', team: 2, delta: 5 }, f.step, pts)).toBe('bad_option');
    expect(applyTeamCommand(f, { cmd: 'adjust', team: 0, delta: 0 }, f.step, pts)).toBe('bad_option');
    expect(applyTeamCommand(f, { cmd: 'adjust', team: 0, delta: 101 }, f.step, pts)).toBe('bad_option');
    expect(applyTeamCommand(f, { cmd: 'adjust', team: 0, delta: 1.5 }, f.step, pts)).toBe('bad_option');
    expect(applyTeamCommand(newTeamFlow(1, ['A', 'B']), { cmd: 'adjust', team: 0, delta: 5 }, 1, pts)).toBe('bad_state');
  });

  it('計分的隊伍編號不對就不收', () => {
    const f = run(run(newTeamFlow(1, ['A', 'B']), { cmd: 'next' }), { cmd: 'next' });
    expect(applyTeamCommand(f, { cmd: 'score', correct: [2] }, f.step, pts)).toBe('bad_option');
    expect(applyTeamCommand(f, { cmd: 'score', correct: [-1] }, f.step, pts)).toBe('bad_option');
  });

  it('連點兩下只算一次：第二下帶的是舊的編號', () => {
    const f = newTeamFlow(2, ['A', 'B']);
    const once = run(f, { cmd: 'next' });
    expect(applyTeamCommand(once, { cmd: 'next' }, f.step, pts)).toBe('stale');
  });

  it('提前結束：有計過分就到總成績，還沒計分就直接結束', () => {
    const lobby = newTeamFlow(3, ['A', 'B']);
    expect(run(lobby, { cmd: 'end' }).phase).toBe('ended');
    const q = run(run(run(run(lobby, { cmd: 'next' }), { cmd: 'next' }), { cmd: 'score', correct: [0] }), { cmd: 'next' });
    expect(run(q, { cmd: 'end' }).phase).toBe('final');
  });

  it('排名：同分並列同一名次，下一名跳號', () => {
    const f = { teams: ['A', 'B', 'C', 'D'], points: [[10, 20, 20, 0]], adjust: [0, 0, 0, 5] };
    expect(rankTeams(f).map((t) => [t.name, t.r])).toEqual([['B', 1], ['C', 1], ['A', 3], ['D', 4]]);
  });
});

describe('隊名', () => {
  it('去掉空白行與前後空白；太少、太多、太長、重複都擋', () => {
    expect(checkTeams([' 業務部 ', '', '研發部'])).toEqual({ ok: true, teams: ['業務部', '研發部'] });
    expect(checkTeams(['只有一隊']).ok).toBe(false);
    expect(checkTeams(Array.from({ length: 61 }, (_, i) => `隊${i}`)).ok).toBe(false);
    expect(checkTeams(['一二三四五六七八九十一二三四五六七八九十一', '乙']).ok).toBe(false);
    expect(checkTeams(['甲', '甲'])).toEqual({ ok: false, error: '隊名重複：「甲」' });
    expect(checkTeams('甲').ok).toBe(false);
  });
});
