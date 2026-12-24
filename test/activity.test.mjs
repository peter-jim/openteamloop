import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectActivity } from '../src/activity.mjs';

const repo = 'demo-shop/catalog';
const since = new Date('2026-04-03T16:00:00Z');
const until = new Date('2026-04-04T16:00:00Z');
const old = '2026-04-01T12:00:00Z', recent = '2026-04-04T03:00:00Z';
const later = '2026-04-05T12:00:00Z';
const sha = 'a'.repeat(40);
const pr = {
  number: 7, title: 'Improve search', body: 'Use product names.', user: { login: 'writer' },
  state: 'open', created_at: old, updated_at: recent, head: { sha },
};
const review = { id: 23, user: { login: 'reader' }, submitted_at: recent, state: 'APPROVED' };
const commit = {
  sha, author: null, commit: {
    author: { name: 'Real name', email: 'private@example.test' },
    committer: { date: since.toISOString() }, message: 'Update search\nPrivate body',
  },
};

function scan(handler, options) {
  const calls = [];
  const result = collectActivity(repo, {
    since, until, ...options,
    fetchImpl: async (href, init) => {
      const url = new URL(href);
      const path = url.pathname.slice(('/repos/' + repo + '/').length);
      calls.push({ path, url, init });
      const data = await handler(path, url.searchParams, calls.length);
      return data instanceof Response ? data : Response.json(data ?? []);
    },
  });
  return result.then(report => ({ report, calls }));
}

test('scans commits and PRs with distinct author, merger and reviewer evidence', async () => {
  const branch = 'release/ui&next=true';
  const token = 'mock-private-credential';
  const { report, calls } = await scan((path, query) => {
    if (path === 'commits') return [commit, commit, {
      ...commit, sha: 'b'.repeat(40), commit: { committer: { date: until.toISOString() } },
    }];
    if (path === 'pulls') return query.get('page') === '1'
      ? Response.json([{ ...pr, state: 'closed', merged_at: recent }], {
        headers: { Link: '<https://bad.example/next>; rel="next"' },
      })
      : [{ ...pr, number: 10, updated_at: old }];
    if (path === 'pulls/7') return { merged_by: { login: 'merger' } };
    if (path === 'pulls/7/reviews') return [
      review, review, { ...review, id: 24, submitted_at: old },
      { ...review, id: 25, submitted_at: until.toISOString() },
      { ...review, id: 26, state: 'PENDING' },
    ];
    if (path === 'pulls/7/files') return [
      { filename: 'app.css', changes: 1 }, { filename: 'src/search.js', changes: 20, patch: '+rawPatch' },
    ];
    if (path === 'commits/' + sha + '/check-runs') return { check_runs: [
      { conclusion: 'failure', completed_at: recent }, { conclusion: 'success', completed_at: later },
      { status: 'in_progress', started_at: recent }, { conclusion: 'success', completed_at: old },
    ] };
  }, { branch, token });
  assert.deepEqual(report.gaps, []);
  assert.equal(report.branch, branch);
  assert.equal(calls[0].url.searchParams.get('sha'), branch);
  assert.equal(calls[0].url.searchParams.get('next'), null);
  assert.equal(calls[0].url.searchParams.get('since'), since.toISOString());
  assert.equal(calls[0].url.searchParams.get('until'), until.toISOString());
  assert.equal(calls[2].url.searchParams.get('page'), '2');
  for (const { url, init } of calls) {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.ok(!url.href.includes(token));
  }
  assert.deepEqual(report.commits, [{
    sha, branch, committedAt: since.toISOString(), author: 'unknown', title: 'Update search', url: 'https://github.com/' + repo + '/commit/' + sha,
  }]);
  assert.deepEqual(report.pulls, [{
    number: 7, title: pr.title, description: pr.body, url: 'https://github.com/' + repo + '/pull/7',
    author: 'writer', mergedBy: 'merger', opened: false, merged: true, updated: true, state: 'merged',
    files: ['src/search.js', 'app.css'], checks: '1 failure, 1 pending',
  }]);
  assert.deepEqual(report.reviews, [{
    author: 'reader', number: 7, title: pr.title, state: 'APPROVED',
    url: 'https://github.com/' + repo + '/pull/7#pullrequestreview-23',
  }]);
  assert.doesNotMatch(JSON.stringify(report), /rawPatch|Real name|private@|Private body/);
});

test('queries PRs once across branches and counts common commit history once', async () => {
  const { report, calls } = await scan((path, query) => {
    if (path === 'commits') return query.get('sha') === 'dev'
      ? [commit, commit, { ...commit, sha: 'c'.repeat(40) }] : [commit];
    if (path === 'pulls') return [pr];
    if (path === 'pulls/7/reviews') return [review];
    if (path.endsWith('/check-runs')) return { check_runs: [] };
  }, { branch: ['main', 'dev', 'dev'] });
  assert.deepEqual(report.gaps, []);
  assert.equal(report.branch, 'main, dev');
  assert.deepEqual(report.commits.map(c => c.branch), ['main, dev', 'dev']);
  assert.deepEqual(calls.filter(c => c.path === 'commits').map(c => c.url.searchParams.get('sha')), ['main', 'dev']);
  assert.equal(calls.filter(c => c.path === 'pulls').length, 1);
  assert.equal(calls.filter(c => c.path === 'pulls/7/reviews').length, 1);
  assert.equal(report.reviews.length, 1);
});

test('keeps PRs and other branches visible if one branch fails', async () => {
  const { report } = await scan((path, query) => {
    if (path === 'commits') return query.get('sha') === 'dev' ? [commit] : new Response('', { status: 404 });
    if (path === 'pulls') return [pr];
    if (path.endsWith('/check-runs')) return { check_runs: [] };
  }, { branch: ['removed', 'dev'] });
  assert.equal(report.commits[0].branch, 'dev');
  assert.equal(report.pulls[0].number, 7);
  assert.match(report.gaps.join(' '), /branch #1 unavailable .*404/);
});

test('keeps events from PRs updated after the cutoff, excluding future merges and later snapshots', async () => {
  const after = { ...pr, updated_at: later, state: 'closed', merged_at: later };
  const { report, calls } = await scan(path => {
    if (path === 'pulls') return [
      after, { ...after, number: 8, created_at: since.toISOString() },
      { ...after, number: 9, created_at: until.toISOString() },
      { ...after, number: 10 }, { ...after, number: 11, merged_at: recent, merged_by: { login: 'bot[bot]' } },
    ];
    if (path === 'pulls/7/reviews') return [review];
  });
  assert.equal(report.branch, 'default');
  assert.ok(!calls[0].url.searchParams.has('sha'));
  assert.deepEqual(report.gaps, []);
  assert.equal(report.reviews.length, 1);
  assert.deepEqual(report.pulls.map(p => p.number), [8, 11, 7]);
  assert.equal(report.pulls[0].opened, true);
  assert.equal(report.pulls[0].merged, false);
  assert.equal(report.pulls[1].mergedBy, 'bot[bot]');
  assert.equal(report.pulls[2].state, 'unknown');
  assert.ok(report.pulls.every(p => !p.updated && !p.description && !p.files.length));
  assert.ok(!calls.some(c => /files|check-runs|pulls\/9/.test(c.path)));
});

test('reports permission gaps without echoing error bodies, credentials or code', async () => {
  const token = 'private-secret';
  const { report } = await scan(path => {
    if (path === 'commits') throw new Error('upstream-private');
    if (path === 'pulls') return [{
      ...pr, title: 'Hello\x1b\n' + token + ' private@example.test',
      body: 'Overview.\n```js\nleakedCode\n```\n+rawDiff\n-rawDiff',
    }];
    if (path.endsWith('/files')) return [
      { filename: '../relative' }, { filename: token }, { filename: '/absolute' },
    ];
    return new Response('upstream-private', { status: 403 });
  }, { token });
  assert.match(report.gaps.join(' '), /Commits unavailable/);
  assert.match(report.gaps.join(' '), /checks unavailable .*403/);
  assert.equal(report.pulls[0].description, 'Overview.');
  assert.doesNotMatch(JSON.stringify(report), /private-secret|upstream-private|relative|absolute|leakedCode|rawDiff|example.test|u001b/);
});

test('treats exhausted quota, secondary throttling and cancellation as incomplete scans', async () => {
  for (const response of [
    new Response('hidden', { status: 429 }),
    new Response('hidden', { status: 403, headers: { 'Retry-After': '10' } }),
    Response.json({ message: 'Secondary rate limit (hidden)' }, { status: 403 }),
    Response.json([commit], { headers: { 'X-RateLimit-Remaining': '0' } }),
  ]) {
    const { report, calls } = await scan(() => response);
    assert.equal(calls.length, 1);
    assert.equal(report.commits.length, response.ok ? 1 : 0);
    assert.match(report.gaps.join(' '), /rate limit/);
    assert.doesNotMatch(JSON.stringify(report), /hidden/);
  }
  const { report, calls } = await scan(() => [], { signal: AbortSignal.abort() });
  assert.equal(calls.length, 0);
  assert.match(report.gaps.join(' '), /aborted/);
});

test('caps request and pagination costs even with unlimited next links', async () => {
  const { calls, report } = await scan(path => {
    const rows = path === 'pulls' ? Array.from({ length: 25 }, (_, i) => ({ ...pr, number: i + 1 })) :
      path === 'commits' ? [commit] : [review];
    return Response.json(rows, { headers: { Link: '<https://invalid.example>; rel="next"' } });
  });
  assert.equal(calls.length, 30);
  assert.match(report.gaps.join(' '), /truncated at 3 pages/);
  assert.match(report.gaps.join(' '), /request limit reached/);
  assert.equal(report.pulls.length, 25);
});

test('rejects unsafe repository names and invalid windows before making requests', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  for (const invalid of ['../test', 'group/..', 'org/%2f', 'org/name?x', 'https://bad.example/a']) {
    await assert.rejects(collectActivity(invalid, { since, until, fetchImpl }), /OWNER\/REPO/);
  }
  await assert.rejects(collectActivity(repo, { since, until: since, fetchImpl }), /date window/);
  await assert.rejects(collectActivity(repo, { since, until, branch: ['main', '\nbad'], fetchImpl }), /branch/);
  assert.equal(calls, 0);
});

test('fine-grained PAT uses only Actions and statuses in the activity window', async () => {
  const { calls, report } = await scan(path => {
    if (path === 'pulls') return [pr, { ...pr, number: 10 }];
    if (path === 'actions/runs') return { workflow_runs: [
      { id: 1, status: 'completed', conclusion: 'failure', updated_at: recent },
      { id: 2, status: 'completed', conclusion: 'success', run_started_at: recent, updated_at: later },
      { id: 3, status: 'in_progress', run_started_at: since.toISOString() },
    ] };
    if (path === 'commits/' + sha + '/status') return { statuses: [
      { context: 'lint', state: 'success', updated_at: until.toISOString() },
      { context: 'deploy', state: 'error', updated_at: recent },
      { context: 'approval', state: 'pending', created_at: old },
    ] };
  }, { token: 'github_pat_mock_only' });
  assert.deepEqual(report.gaps, []);
  assert.deepEqual(report.pulls.map(p => p.checks), ['2 failure, 1 in_progress', '2 failure, 1 in_progress']);
  assert.equal(calls.filter(c => c.path === 'actions/runs').length, 1);
  assert.equal(calls.filter(c => c.path.endsWith('/status')).length, 1);
  assert.ok(!calls.some(c => c.path.endsWith('/check-runs')));
});

test('CI rate limit stops the entire activity scan', async () => {
  const { calls, report } = await scan(path => {
    if (path === 'pulls') return [pr, { ...pr, number: 10, head: { sha: 'b'.repeat(40) } }];
    if (path === 'actions/runs') return new Response('', { status: 429 });
  }, { token: 'github_pat_mock_only' });
  assert.equal(calls.at(-1).path, 'actions/runs');
  assert.match(report.gaps.join(' '), /rate limit/);
  assert.ok(report.pulls.every(p => p.checks === 'unknown'));
});
