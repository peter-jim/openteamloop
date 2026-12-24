import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectHybrid } from '../src/hybrid.mjs';
import { windowFor } from '../src/clock.mjs';
import { digest } from '../src/digest.mjs';

const repo = 'demo-shop/catalog';
const directory = 'fake-cache';
const token = 'fixture-credential';
const { since, until } = windowFor('yesterday', new Date('2026-04-05T03:00:00Z'), 'Asia/Shanghai');
const start = '2026-04-04T00:00:00+08:00';
const end = '2026-04-05T00:00:00+08:00';
const recent = '2026-04-04T10:00:00+08:00';
const sshGap = 'SSH 仅同步提交，PR、评审和 CI 不可见。作者来自 Git 署名。';
const limitGap = '已到 150 层历史边界，可能遗漏窗口内更早的提交。';
const sha = 'a'.repeat(40);
const pr = {
  number: 17, title: 'Confirm return window', user: { login: 'opener' },
  created_at: start, updated_at: recent, state: 'open', head: { sha },
};

function gitCommit(id, branch, author = 'Test Writer') {
  return { sha: id, branch, author, committedAt: since.toISOString(), title: 'Git title',
    url: 'https://github.com/' + repo + '/commit/' + id };
}
function githubCommit(id, date, login) {
  return { sha: id, author: login && { login }, commit: { committer: { date }, message: 'API title' } };
}
function snapshot(branch, commits, gaps = [sshGap]) {
  return { repo, branch, commits, pulls: [], reviews: [], gaps };
}
function scan(source, reply, overrides = {}) {
  const calls = [];
  const report = collectHybrid(repo, {
    directory, since, until, token, sshImpl: async (slug, args) => {
      assert.equal(slug, repo);
      assert.deepEqual(args, { directory, since, until });
      return source;
    },
    fetchImpl: async (href, init) => {
      const url = new URL(href);
      const path = url.pathname.slice(('/repos/' + repo + '/').length);
      calls.push({ path, query: url.searchParams, init });
      const data = reply?.(path, url.searchParams);
      return data instanceof Response ? data : Response.json(data ?? []);
    },
    ...overrides,
  });
  return report.then(row => ({ row, calls }));
}

test('hybrid merges by full SHA, preserves SSH-only work, and loads PR activity once per window', async () => {
  const b = 'b'.repeat(40), c = 'c'.repeat(40), d = 'd'.repeat(40);
  const source = snapshot('main, feature/ui', [
    gitCommit(sha, 'main'), gitCommit(b, 'feature/ui'), gitCommit(c, 'main, feature/ui'),
  ], [sshGap, limitGap]);
  const original = structuredClone(source);
  const { row, calls } = await scan(source, (path, query) => {
    if (path === 'commits') return query.get('sha') === 'main'
      ? [githubCommit(sha.toUpperCase(), start, 'writer'), githubCommit(c, start, null), githubCommit(d, recent, 'other')]
      : [githubCommit(sha, start, 'writer'), githubCommit('e'.repeat(40), end, 'tomorrow')];
    if (path === 'pulls') return [pr];
    if (path === 'pulls/17/reviews') return [
      { id: 1, user: { login: 'reader' }, submitted_at: start, state: 'APPROVED' },
      { id: 2, user: { login: 'tomorrow' }, submitted_at: end, state: 'COMMENTED' },
    ];
    if (path.endsWith('/check-runs')) return { check_runs: [
      { completed_at: recent, conclusion: 'failure' }, { completed_at: end, conclusion: 'success' },
    ] };
  });
  assert.deepEqual(source, original);
  assert.equal(row.branch, 'main, feature/ui');
  assert.deepEqual(row.commits.map(c => c.sha), [d, sha, b, c]);
  assert.deepEqual(row.commits[1], gitCommit(sha, 'main, feature/ui', 'writer'));
  assert.deepEqual(row.commits[2], { ...original.commits[1], authorSource: 'git' });
  assert.deepEqual(row.commits[3], { ...original.commits[2], authorSource: 'git' });
  assert.equal(row.pulls[0].checks, '1 failure');
  assert.equal(row.pulls[0].opened, true);
  assert.deepEqual(row.reviews.map(r => r.author), ['reader']);
  assert.ok(row.gaps.includes(limitGap));
  assert.match(row.gaps.join(), /部分提交保留 Git 署名/);
  assert.doesNotMatch(row.gaps.join(), /SSH/);
  const commits = calls.filter(call => call.path === 'commits');
  assert.deepEqual(commits.map(c => c.query.get('sha')), ['main', 'feature/ui']);
  assert.equal(commits[0].query.get('since'), '2026-04-03T16:00:00.000Z');
  assert.equal(commits[0].query.get('until'), '2026-04-04T16:00:00.000Z');
  assert.equal(calls.filter(call => call.path === 'pulls').length, 1);
  assert.ok(calls.every(call => call.init.headers.Authorization === 'Bearer ' + token));
  assert.match(digest([row]), /新开 PR 1 · 合并 0 · 评审 1/);
});

test('an inactive remote can still have reviews without implying activity on the default branch', async () => {
  const label = '近 14 天无活跃分支';
  const { row, calls } = await scan(snapshot(label, []), path => {
    if (path === 'commits') return [githubCommit(sha, recent, 'unexpected')];
    if (path === 'pulls') return [{ ...pr, created_at: '2026-03-01T00:00:00Z', updated_at: end }];
    if (path.endsWith('/reviews')) return [{ id: 3, state: 'APPROVED', submitted_at: recent, user: { login: 'reader' } }];
  });
  assert.deepEqual(calls.map(c => c.path), ['pulls', 'pulls/17/reviews']);
  assert.deepEqual(row.commits, []);
  assert.deepEqual(row.gaps, []);
  assert.equal(row.reviews.length, 1);
  assert.equal(row.branch, label);
  assert.doesNotMatch(digest([row]), /默认分支/);
});

test('shared histories only need one REST lookup and hidden labels are never sent', async () => {
  const source = snapshot('main, feature, [redacted], too-long…', [
    gitCommit(sha, 'main, feature, [redacted], too-long…'),
  ]);
  const { row, calls } = await scan(source, path => path === 'commits' ? [githubCommit(sha, recent, 'writer')] : []);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].query.get('sha'), 'main');
  assert.deepEqual(row.gaps, []);
  assert.equal(row.commits[0].branch, source.branch);
  assert.equal(row.commits[0].author, 'writer');
});

test('bounded attribution preserves commits and branch scopes outside the API budget', async () => {
  const commits = Array.from({ length: 64 }, (_, i) => gitCommit(i.toString(16).padStart(40, '0'), 'ref-' + i));
  const source = snapshot(commits.map(c => c.branch).join(', '), commits);
  const { row, calls } = await scan(source, () => []);
  assert.equal(calls.length, 6);
  assert.deepEqual(row.commits, commits.map(c => ({ ...c, authorSource: 'git' })));
  assert.equal(row.branch, source.branch);
  assert.match(row.gaps.join(), /Git 署名/);
});

test('missing token bypasses REST, while API rejection, abort and rate limits preserve SSH evidence', async () => {
  const source = snapshot('main', [gitCommit(sha, 'main')]);
  const offline = await scan(source, null, { token: undefined });
  const fallback = { ...source, commits: source.commits.map(c => ({ ...c, authorSource: 'git' })) };
  assert.deepEqual(offline.row, fallback);
  assert.deepEqual(offline.calls, []);
  const aborted = await scan(source, null, { signal: AbortSignal.abort() });
  assert.deepEqual(aborted.calls, []);
  assert.match(aborted.row.gaps.join(), /aborted/);
  const limited = await scan(source, () => new Response(token, { status: 429 }));
  assert.equal(limited.calls.length, 1);
  assert.match(limited.row.gaps.join(), /rate limit/);
  const denied = await scan(source, () => new Response(token, { status: 401 }));
  assert.match(denied.row.gaps.join(), /PR list unavailable .*401/);
  const thrown = await scan(source, null, { activityImpl: async () => { throw new Error(token); } });
  assert.match(thrown.row.gaps.join(), /API unavailable/);
  for (const { row } of [aborted, limited, denied, thrown]) {
    assert.deepEqual(row.commits, fallback.commits);
    assert.ok(row.gaps.includes(sshGap));
    assert.ok(!JSON.stringify(row).includes(token));
  }
});

test('a failure to discover SSH refs cannot broaden the commit scope to the default branch', async () => {
  let rest = 0;
  await assert.rejects(scan(null, () => rest++, { sshImpl: async () => { throw new Error('SSH unavailable'); } }), /SSH unavailable/);
  assert.equal(rest, 0);
});

test('a PR-only outage does not downgrade an exact GitHub account match', async () => {
  const source = snapshot('main', [gitCommit(sha, 'main', 'Writer')]);
  const { row } = await scan(source, path => path === 'commits'
    ? [githubCommit(sha, recent, 'writer')] : new Response('', { status: 403 }));
  assert.equal(row.commits[0].author, 'writer');
  assert.equal(row.commits[0].authorSource, undefined);
  assert.match(row.gaps.join(' '), /PR list unavailable/);
  assert.doesNotMatch(row.gaps.join(' '), /Git 署名|SSH/);
});
