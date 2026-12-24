import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubReport } from '../src/github.mjs';

const repo = 'demo-shop/catalog';
const now = new Date('2026-04-04T08:00:00Z');
const recent = '2026-04-04T06:00:00Z';
const old = '2026-04-01T01:00:00Z';
const sample = {
  number: 7, state: 'closed', merged_at: recent, updated_at: recent,
  user: { login: 'author' }, title: 'Fix card label', body: 'Make labels consistent.',
  head: { sha: 'a'.repeat(40) },
};

test('reads pages only on GitHub and separates PR author from reviewers', async () => {
  const requests = [];
  const fetchImpl = async (href, options) => {
    const url = new URL(href);
    requests.push({ url, options });
    const page = url.searchParams.get('page');
    if (url.pathname.endsWith('/pulls')) {
      if (page === '1') return Response.json([sample], {
        headers: { link: '<https://invalid.example/page2>; rel="next"' },
      });
      return Response.json([sample, { ...sample, number: 6, updated_at: old }]);
    }
    if (url.pathname.endsWith('/reviews')) return Response.json([
      { id: 21, user: { login: 'reviewer' }, submitted_at: recent, state: 'APPROVED' },
      { id: 20, user: { login: 'previous' }, submitted_at: old, state: 'COMMENTED' },
    ]);
    if (url.pathname.endsWith('/files')) return Response.json([
      { filename: 'card.js', patch: '@@\n-oldLabel\n+newLabel\n+thirdLine', changes: 3 },
    ]);
    return Response.json({ check_runs: [{ conclusion: 'success' }, { status: 'queued' }] });
  };
  const token = 'mock-credential';
  const report = await githubReport(repo, { now, token, fetchImpl });
  assert.equal(requests.length, 5);
  for (const { url, options } of requests) {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    assert.ok(!url.href.includes(token));
  }
  assert.equal(requests[1].url.searchParams.get('page'), '2');
  assert.match(report, /## `author`[\s\S]*merged.*Fix card label/);
  assert.match(report, /Make labels consistent/);
  assert.match(report, /## `reviewer`[\s\S]*#pullrequestreview-21.*APPROVED/);
  assert.match(report, /card.js[\s\S]*newLabel/);
  assert.match(report, /1 success, 1 queued/);
  assert.match(report, /deployment: unknown/);
  assert.doesNotMatch(report, /thirdLine|previous|#6|mock-credential|Coverage gaps/);
});

test('reports incomplete coverage, conceals credentials and ignores terminal controls', async () => {
  const token = 'pretend-private-value';
  const fetchImpl = async href => {
    const path = new URL(href).pathname;
    if (path.endsWith('/pulls')) return Response.json([
      { ...sample, body: token, title: 'Test\x1b[32m\n## Forged' },
    ]);
    if (path.endsWith('/files')) return Response.json([
      { filename: '.env.local', patch: '+privateContent' },
      { filename: 'card.js', patch: '+api_key = privateData\n+' + token },
    ]);
    if (path.endsWith('/reviews')) throw new Error(token);
    return new Response(token, { status: 403 });
  };
  const report = await githubReport(repo, { now, token, fetchImpl });
  assert.match(report, /Coverage gaps/);
  assert.match(report, /checks unavailable.*403/);
  assert.match(report, /reviews unavailable/);
  assert.match(report, /\[redacted\]/);
  assert.doesNotMatch(report, /pretend-private-value|privateContent|privateData|\x1b|\n## Forged/);
});

test('initial failure is distinct from no recent PRs', async () => {
  const empty = await githubReport(repo, { now, hours: 1, fetchImpl: async () => Response.json([sample]) });
  assert.match(empty, /No visible PR updates/);
  await assert.rejects(githubReport(repo, { fetchImpl: async () => new Response('private', { status: 404 }) }),
    { message: 'PR list unavailable on page 1 (HTTP 404)' });
});

test('rejects URLs, malformed slugs and invalid windows before requesting data', async () => {
  let count = 0;
  const fetchImpl = async () => { count++; };
  for (const name of ['https://invalid.example/path', 'demo-shop/..', '../catalog', 'demo-shop/catalog?x']) {
    await assert.rejects(githubReport(name, { fetchImpl }), /Usage/);
  }
  await assert.rejects(githubReport(repo, { hours: -1, fetchImpl }), /Usage/);
  assert.equal(count, 0);
});

test('distinguishes exhausted API quota from missing activity and stops expansion', async () => {
  const limit = () => new Response('private', {status:403, headers:{'X-RateLimit-Remaining':'0'}});
  await assert.rejects(githubReport(repo,{now,fetchImpl:async () => limit()}), /rate limit reached/);
  let calls = 0;
  const report = await githubReport(repo,{now,fetchImpl:async () =>
    ++calls === 1 ? Response.json([sample]) : limit()});
  assert.equal(calls,2);
  assert.match(report,/Coverage gaps/);
  assert.match(report,/Further requests skipped/);
  assert.doesNotMatch(report,/private/);
});
