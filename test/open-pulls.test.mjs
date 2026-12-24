import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectOpenPulls } from '../src/open-pulls.mjs';

const repo = 'demo-shop/catalog';
const now = new Date('2026-04-05T00:00:00Z');
const sha = 'a'.repeat(40);
const token = 'mock-private-value';
const pr = {
  number: 8, title: 'Improve search', body: 'Show matches.', state: 'open', draft: false,
  user: { login: 'writer' }, updated_at: '2024-01-02T00:00:00Z',
  requested_reviewers: [{ login: 'reader' }], requested_teams: [{ slug: 'catalog' }],
  head: { ref: 'feature/search', sha }, base: { ref: 'main' },
};
const next = rows => Response.json(rows, { headers: { Link: '<https://invalid.example/page>; rel="next"' } });
const review = (login, state, day = 1) => ({
  user: { login }, state, submitted_at: '2024-01-0' + day + 'T12:00:00Z',
});

async function scan(handler, opts = {}) {
  const calls = [];
  const report = await collectOpenPulls(repo, { now, token, ...opts, fetchImpl: async (href, init) => {
    const url = new URL(href);
    const path = url.pathname.slice(('/repos/' + repo + '/').length);
    calls.push({ url, init, path });
    const data = await handler(path, Number(url.searchParams.get('page')), calls.length);
    if (data instanceof Response) return data;
    return Response.json(data ?? (path.endsWith('/check-runs') ? { check_runs: [] } :
      /^pulls\/\d+$/.test(path) ? {} : []));
  } });
  return { calls, report };
}

test('keeps stale PRs and drafts, and follows pagination without trusting upstream URLs', async () => {
  const { report, calls } = await scan((path, page) => {
    if (path === 'pulls') return page === 1 ? next([pr]) : [
      pr, { ...pr, number: 9, draft: true, requested_reviewers: [], requested_teams: [] },
      { ...pr, number: 10, state: 'closed' },
    ];
    if (path === 'pulls/8') return { mergeable: false, mergeable_state: 'dirty' };
    if (path === 'pulls/9') return { mergeable: null, mergeable_state: 'unknown' };
    if (path === 'pulls/8/files') return page === 1 ? next([{ filename: 'src/search.ts', patch: '+hidden' }]) :
      [{ filename: 'README.md' }];
    if (path.endsWith('/check-runs')) return {
      total_count: 2, check_runs: [page === 1 ? { conclusion: 'failure' } : { status: 'in_progress' }],
    };
  });
  assert.deepEqual(report.gaps, []);
  assert.equal(report.repo, repo);
  assert.equal(report.pulls.length, 2);
  assert.deepEqual(report.pulls[0], {
    number: 8, title: pr.title, description: pr.body, author: 'writer', url: 'https://github.com/' + repo + '/pull/8',
    updatedAt: '2024-01-02T00:00:00.000Z', draft: false, conflict: true, head: 'feature/search', base: 'main',
    checks: '1 failure, 1 in_progress', files: ['src/search.ts', 'README.md'],
    requestedReviewers: ['reader', 'team/catalog'], changesRequested: [],
  });
  assert.equal(report.pulls[1].draft, true);
  assert.equal(report.pulls[1].conflict, null);
  assert.deepEqual(report.pulls[1].requestedReviewers, []);
  assert.equal(calls[0].url.searchParams.get('state'), 'open');
  assert.equal(calls[0].url.searchParams.get('direction'), 'asc');
  assert.ok(!calls[0].url.searchParams.has('since'));
  assert.equal(calls[1].url.searchParams.get('page'), '2');
  for (const { url, init } of calls) {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.ok(!url.href.includes(token));
    if (url.pathname.endsWith('/check-runs')) assert.equal(url.searchParams.get('filter'), 'latest');
  }
});

test('tracks each reviewer independently and preserves objections after comments', async () => {
  const { report } = await scan((path, page) => {
    if (path === 'pulls') return [pr];
    if (path === 'pulls/8') return { mergeable: true, mergeable_state: 'blocked' };
    if (path.endsWith('/reviews')) return page === 1 ? next([
      review('first', 'CHANGES_REQUESTED'), review('Second', 'CHANGES_REQUESTED'),
      review('third', 'CHANGES_REQUESTED'), review('last', 'CHANGES_REQUESTED', 3),
    ]) : [
      review('other', 'APPROVED', 2), review('first', 'COMMENTED', 2),
      review('second', 'APPROVED', 2), review('third', 'DISMISSED', 2),
      review('last', 'APPROVED', 1), review('first', 'PENDING', 3),
    ];
  });
  assert.deepEqual(report.pulls[0].changesRequested, ['first', 'last']);
  assert.equal(report.pulls[0].conflict, false);
  assert.equal(report.pulls[0].checks, 'unknown');
});

test('uses fresh details when the head changed, ignoring PRs already closed', async () => {
  const newSha = 'b'.repeat(40);
  const { calls, report } = await scan(path => {
    if (path === 'pulls') return [pr, { ...pr, number: 9 }];
    if (path === 'pulls/8') return { number: 8, head: { ref: 'new', sha: newSha } };
    if (path === 'pulls/9') return { state: 'closed' };
  });
  assert.equal(report.pulls.length, 1);
  assert.equal(report.pulls[0].head, 'new');
  assert.ok(calls.some(c => c.path === 'commits/' + newSha + '/check-runs'));
  assert.ok(!calls.some(c => c.path.includes(sha) || c.path.includes('pulls/9/')));
});

test('incomplete reviews and checks stay unknown, even if the first pages look clear', async () => {
  const { report } = await scan((path, page) => {
    if (path === 'pulls') return [pr];
    if (path.endsWith('/reviews')) return page === 1 ? next([review('reader', 'APPROVED')]) :
      new Response('private', { status: 403 });
    if (path.endsWith('/check-runs')) return next({ check_runs: [{ conclusion: 'success' }] });
    if (path.endsWith('/files')) throw new Error('private');
  });
  assert.equal(report.pulls[0].changesRequested, null);
  assert.equal(report.pulls[0].checks, 'unknown');
  assert.equal(report.pulls[0].files, null);
  assert.match(report.gaps.join(' '), /checks truncated/);
  assert.match(report.gaps.join(' '), /reviews unavailable .*403/);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('redacts credentials and untrusted links, rejects path injection and hides API failures', async () => {
  const { report, calls } = await scan(path => {
    if (path === 'pulls') return [{
      ...pr, title: token, user: { login: token }, html_url: 'https://invalid.example',
      body: 'password=hidden', head: { ref: token, sha: '../evil' },
      requested_reviewers: [{ login: 'secret@example.invalid' }],
    }, { ...pr, number: '../evil' }];
    if (path === 'pulls/8') throw new Error(token);
    if (path.endsWith('/files')) return [{ filename: token }, { filename: '/hidden' }, { filename: '../hidden' }];
    if (path.endsWith('/reviews')) return [review('private@example.invalid', 'CHANGES_REQUESTED')];
  });
  assert.ok(!calls.some(c => c.path.includes('evil')));
  assert.equal(report.pulls[0].changesRequested, null);
  assert.doesNotMatch(JSON.stringify(report), /mock-private-value|hidden|private@|secret@|invalid.example|evil/);
  assert.ok(report.gaps.length);
});

test('stops after quota exhaustion, rate limits, or cancellation and marks unknowns', async () => {
  for (const response of [
    new Response('hidden', { status: 429 }),
    Response.json({ message: 'Secondary rate limit (hidden)' }, { status: 403 }),
    Response.json([pr], { headers: { 'X-RateLimit-Remaining': '0' } }),
  ]) {
    const { report, calls } = await scan(() => response);
    assert.equal(calls.length, 1);
    assert.match(report.gaps.join(' '), /rate limit/);
    assert.doesNotMatch(JSON.stringify(report), /hidden/);
    if (response.ok) {
      assert.equal(report.pulls[0].files, null);
      assert.equal(report.pulls[0].changesRequested, null);
      assert.equal(report.pulls[0].checks, 'unknown');
    }
  }
  const { report, calls } = await scan(() => [], { signal: AbortSignal.abort() });
  assert.equal(calls.length, 0);
  assert.match(report.gaps.join(' '), /aborted/);
});

test('bounds calls while retaining listed PRs without detailed evidence', async () => {
  const { report, calls } = await scan((path, page) => {
    if (path === 'pulls') return next(Array.from({ length: 8 }, (_, i) => ({ ...pr, number: 8 * page + i })));
    if (path.endsWith('/reviews')) return next([review('reader', 'COMMENTED')]);
  });
  assert.equal(calls.length, 50);
  assert.equal(report.pulls.length, 24);
  assert.equal(report.pulls.at(-1).files, null);
  assert.match(report.gaps.join(' '), /request limit/);
  assert.match(report.gaps.join(' '), /PR list truncated/);
  assert.match(report.gaps.join(' '), /details limited/);
});

test('checks repository and date before any requests', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  for (const invalid of ['../test', 'org/..', 'org/%2f', 'org/name?x', 'https://bad.example/a']) {
    await assert.rejects(collectOpenPulls(invalid, { fetchImpl }), /OWNER\/REPO/);
  }
  await assert.rejects(collectOpenPulls(repo, { fetchImpl, now: new Date(NaN) }), /date/);
  assert.equal(calls, 0);
});

test('fine-grained PAT uses live Actions and commit statuses instead of Checks', async () => {
  const { calls, report } = await scan(path => {
    if (path === 'pulls') return [pr, { ...pr, number: 10 }];
    if (path === 'actions/runs') return { workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success' }] };
    if (path.endsWith('/status')) return { statuses: [{ context: 'deploy', state: 'failure' }] };
  }, { token: 'github_pat_mock_only' });
  assert.deepEqual(report.gaps, []);
  assert.deepEqual(report.pulls.map(p => p.checks), ['1 success, 1 failure', '1 success, 1 failure']);
  assert.equal(calls.filter(c => c.path === 'actions/runs').length, 1);
  assert.equal(calls.filter(c => c.path.endsWith('/status')).length, 1);
  assert.ok(!calls.some(c => c.path.endsWith('/check-runs')));
});

test('fine-grained CI consumes the same bounded request budget as PR details', async () => {
  const { calls, report } = await scan(path => {
    if (path === 'pulls') return Array.from({ length: 12 }, (_, i) => ({
      ...pr, number: i + 1, head: { sha: i.toString(16).repeat(40) },
    }));
    if (path === 'actions/runs') return { workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success' }] };
    if (path.endsWith('/status')) return { statuses: [] };
  }, { token: 'github_pat_mock_only' });
  assert.equal(calls.length, 50);
  assert.equal(report.pulls.length, 12);
  assert.equal(report.pulls.at(-1).checks, 'unknown');
  assert.match(report.gaps.join(' '), /request limit/);
});
