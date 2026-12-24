import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/digest.mjs';

const repo = 'demo-shop/catalog';
const label = '今天 · 2026-06-16';
const commit = { author: 'editor', sha: 'a'.repeat(40), title: '统一搜索提示' };
const pull = {
  author: 'writer', number: 9, title: '改进筛选器', state: 'open', checks: '2 success, 1 failure',
  opened: true, updated: true, merged: false,
};
const review = {
  author: 'reader', number: 9, title: pull.title, state: 'CHANGES_REQUESTED',
  url: 'https://github.com/' + repo + '/pull/9#pullrequestreview-88',
};
const scan = { repo, branch: 'main', commits: [commit], pulls: [pull], reviews: [review], gaps: [] };

test('groups verifiable events by actor, separating the author, merger and reviewer', () => {
  const merged = { ...pull, number: 10, opened: false, author: 'someone', merged: true,
    mergedBy: 'integrator', state: 'merged', checks: '1 success' };
  const text = digest([{ ...scan, pulls: [merged, pull] }], { label });
  assert.ok(text.includes(label));
  assert.match(text, /writer · 新开 #9/);
  assert.match(text, /integrator · 合并 #10/);
  assert.doesNotMatch(text, /someone/);
  assert.match(text, /reader · 评审 #9 · 要求修改/);
  assert.match(text, /editor · 提交 aaaaaaaa · main · 统一搜索提示/);
  assert.match(text, /#9 · 未合入 · CI 有失败/);
  assert.match(text, /#10 · 已合并 · CI 通过/);
  assert.ok(text.indexOf('#9') < text.indexOf('#10'));
  assert.match(text, /上线未知/);
  assert.ok(text.includes('https://github.com/' + repo));
});

test('a PR update alone never credits the author, even on a personal query', () => {
  const state = { repo, pulls: [{ ...pull, opened: false }] };
  const team = digest([state]);
  assert.doesNotMatch(team, /writer/);
  assert.match(team, /暂无可核实/);
  const personal = digest([state], { author: 'WRITER' });
  assert.match(personal, /暂无可核实/);
  assert.match(personal, /#9 · 未合入/);
  assert.doesNotMatch(digest([scan], { author: 'other' }), /#9|editor|writer|reader/);
  assert.match(digest([scan], { author: 'READER' }), /reader · 评审/);
});

test('deduplicates across branches but retains distinct reviews and repository scopes', () => {
  const second = { ...scan, repo: repo.toUpperCase(), branch: 'release/v2',
    reviews: [review, { ...review, url: review.url.replace('-88', '-89') }] };
  const text = digest([scan, second, { ...scan, repo: 'demo-shop/app' }]);
  assert.match(text, /提交 2 · 新开 PR 2 · 合并 0 · 评审 3/);
  assert.match(text, /〔1〕aaaaaaaa · main、release\/v2/);
  assert.match(text, /〔2〕#9/);
  assert.match(text, /覆盖 2 个仓库/);
  assert.equal(text.match(/https:\/\/github.com\//g)?.length, 2);
});

test('renders only safe fields, despite forged links, credentials, tags and code', () => {
  const unsafe = 'https://leak.invalid/?token=secret';
  const titles = ['hello <at user_id="all">all</at>', 'ghp_private', 'private@example.invalid',
    'leak.invalid', '@all', '｀privateCode｀', 'const value = "rawCode"', 'hidden\nbody', unsafe];
  const text = digest([{
    repo, branch: 'main@all',
    commits: titles.map((title, i) => ({ author: 'unsafe@example.invalid', title,
      url: unsafe, sha: String(i).repeat(40) })),
    reviews: [{ ...review, title: unsafe, url: unsafe }],
    pulls: [{ ...pull, description: 'privateDescription', files: ['privateFile'],
      url: unsafe, checks: unsafe, title: '@all', mergedBy: unsafe }],
    gaps: [unsafe, 'Commits unavailable (HTTP 403).', 'Reviews limited to 15 PRs.'],
  }, { repo: 'https://leak.invalid' }], { label: unsafe });
  assert.match(text, /覆盖不全.*HTTP 403.*评审有截断/);
  assert.match(text, /CI 未知/);
  assert.doesNotMatch(text, /leak|unsafe|@|<at|private|ghp_|secret|rawCode|hidden|invalid/i);
});

test('compact mode suppresses all titles without losing references or gaps', () => {
  const text = digest([{ ...scan, gaps: ['GitHub rate limit reached.'] }], { compact: true });
  assert.doesNotMatch(text, /改进筛选器|统一搜索提示/);
  assert.match(text, /aaaaaaaa/);
  assert.match(text, /#9/);
  assert.match(text, /GitHub 限流/);
});

test('local snapshots retain Git signatures, and missing PR coverage stays unknown', () => {
  const text = digest([{ repo, commits: [{ ...commit, author: 'Example Author' }],
    gaps: ['仅本机快照（本地分支，可能包含未推送提交）', '本机为浅克隆'] }]);
  assert.match(text, /Example Author · 提交/);
  assert.match(text, /仅本机快照.*PR、评审、CI 不可见.*浅克隆/);
  assert.doesNotMatch(text, /新开 PR 0/);
  assert.match(digest([]), /覆盖不全/);
});

test('SSH reports cover six repositories and retain per-commit branch attribution', () => {
  const reports = Array.from({ length: 6 }, (_, i) => ({
    repo: 'demo-shop/app-' + i, branch: 'main, dev, feature/search',
    commits: Array.from({ length: 80 }, (_, j) => ({
      author: j === 79 ? 'Member ' + i : 'Regular contributor',
      sha: j.toString(16).padStart(8, '0').padEnd(40, 'a'),
      branch: j === 79 ? 'feature/search' : 'main, dev, main',
      title: '改进搜索',
    })), gaps: ['SSH mode. No other metadata.'],
  }));
  const text = digest(reports, { label });
  assert.ok(Buffer.byteLength(text) <= 3500);
  assert.match(text, /提交 480/);
  assert.match(text, /GitHub SSH · 作者为 Git 署名，PR、评审、CI 不可见/);
  assert.doesNotMatch(text, /PR 0|合并 0|评审 0|分支名省略/);
  for (let i = 0; i < 6; i++) {
    assert.ok(text.includes('Member ' + i + ' · 提交 〔' + (i + 1) + '〕0000004f · feature/search'));
    assert.ok(text.includes('https://github.com/demo-shop/app-' + i));
  }
  assert.match(text, /Regular contributor · 提交 〔1〕00000000 · main、dev · 改进搜索/);
  assert.match(text, /消息已截断/);
});

test('keeps whole evidence rows under 3500 bytes, prioritizes risks and announces omissions', () => {
  const commits = Array.from({ length: 350 }, (_, i) => ({
    ...commit, sha: i.toString(16).padStart(40, '0'), title: '📚'.repeat(60),
  }));
  const text = digest([{ ...scan, commits: [...commits, { ...commit, author: 'occasional' }],
    gaps: ['PR list truncated at 3 pages.'] }], { label });
  assert.ok(Buffer.byteLength(text) <= 3500);
  assert.ok(text.isWellFormed());
  assert.match(text, /提交 351/);
  assert.match(text, /occasional/);
  assert.match(text, /#9 · 未合入/);
  assert.match(text, /覆盖不全/);
  assert.match(text, /消息已截断/);
});
