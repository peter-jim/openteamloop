import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectCI } from '../src/ci-evidence.mjs';

const repo = 'demo-shop/catalog';
const sha = 'a'.repeat(40);
const token = 'github_pat_mock_only';
const action = {
  id: 11, head_sha: sha, name: 'Build', status: 'completed', conclusion: 'success',
  html_url: 'https://invalid.example/not-allowed',
};
const next = data => Response.json(data, { headers: { Link: '<https://invalid.example/next>; rel="next"' } });

async function scan(handler, options = {}) {
  const calls = [];
  const result = await collectCI(repo, sha, { token, ...options, fetchImpl: async (href, init) => {
    const url = new URL(href);
    calls.push({ url, init });
    const data = await handler(url.pathname.endsWith('/actions/runs'), Number(url.searchParams.get('page')));
    return data instanceof Response ? data : Response.json(data);
  } });
  return { calls, result };
}

test('combines Actions and latest commit statuses for a single SHA over trusted pages', async () => {
  const { calls, result } = await scan((isAction, page) => {
    if (isAction) return page === 1 ? next({ workflow_runs: [action] }) : {
      workflow_runs: [action, { ...action, id: 12, name: 'Lint', status: 'queued', conclusion: null }],
    };
    return { total_count: 2, statuses: page === 1 ?
      [{ context: 'deploy', state: 'failure', target_url: 'https://invalid.example' }] :
      [{ context: 'policy', state: 'success' }] };
  });
  assert.equal(calls.length, 4);
  for (const { url, init } of calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(url.origin, 'https://api.github.com');
    assert.ok(!url.href.includes(token));
    if (url.pathname.endsWith('/actions/runs')) assert.equal(url.searchParams.get('head_sha'), sha);
    else assert.equal(url.pathname, '/repos/' + repo + '/commits/' + sha + '/status');
  }
  assert.deepEqual(result, {
    checks: '2 success, 1 queued, 1 failure', gaps: [],
    runs: [
      { id: 11, name: 'Build', status: 'completed', conclusion: 'success', url: 'https://github.com/' + repo + '/actions/runs/11' },
      { id: 12, name: 'Lint', status: 'queued', conclusion: null, url: 'https://github.com/' + repo + '/actions/runs/12' },
    ],
    statuses: [{ context: 'deploy', state: 'failure' }, { context: 'policy', state: 'success' }],
  });
});

test('distinguishes missing, pending, errored and unknown results', async () => {
  const { result } = await scan(actions => actions ? { workflow_runs: [] } : { state: 'pending', statuses: [] });
  assert.equal(result.checks, 'unknown');
  assert.deepEqual(result.gaps, []);
  const pending = await scan(actions => actions ?
    { workflow_runs: [{ ...action, status: 'waiting', conclusion: null }] } :
    { statuses: [{ context: 'Lint', state: 'error' }, { context: 'lint', state: 'success' }] });
  assert.equal(pending.result.checks, '1 pending, 1 failure');
  assert.deepEqual(pending.result.statuses, [{ context: 'Lint', state: 'error' }]);
});

test('never reports passing CI on missing permission or truncated pages', async () => {
  const { result } = await scan(actions => actions ? { workflow_runs: [action] } :
    new Response('private', { status: 403 }));
  assert.equal(result.checks, 'unknown');
  assert.equal(result.runs.length, 1);
  assert.match(result.gaps.join(' '), /statuses.*403/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const truncated = await scan(actions => next(actions ? { workflow_runs: [action] } :
    { statuses: [{ context: 'policy', state: 'success' }] }));
  assert.equal(truncated.calls.length, 6);
  assert.equal(truncated.result.checks, 'unknown');
  assert.equal(truncated.result.gaps.length, 2);
  assert.match(truncated.result.gaps.join(' '), /truncated at 3 pages/);
});

test('filters mismatched runs and strips secrets from names, contexts and errors', async () => {
  const { result } = await scan(actions => actions ? {
    workflow_runs: [
      { ...action, head_sha: 'b'.repeat(40), name: 'wrong SHA' },
      { ...action, id: 22, name: 'test ' + token },
      { ...action, id: 23, name: 'contact@example.test' },
      { ...action, id: 24, conclusion: 'untrusted-content' },
    ],
  } : { statuses: [{ context: 'Bearer private', state: 'failure' }] });
  assert.equal(result.checks, 'unknown');
  assert.equal(result.runs.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /wrong SHA|untrusted-content|github_pat_|private|contact@|invalid.example/);
  const broken = await scan(() => { throw new Error(token); });
  assert.equal(broken.result.checks, 'unknown');
  assert.doesNotMatch(JSON.stringify(broken.result), /github_pat_/);
});

test('stops on throttling, primary limit, secondary limit or abort', async () => {
  for (const response of [
    new Response('hidden', { status: 429 }),
    Response.json({ message: 'Secondary rate limit hidden' }, { status: 403 }),
    Response.json({ workflow_runs: [action] }, { headers: { 'X-RateLimit-Remaining': '0' } }),
  ]) {
    const { result, calls } = await scan(() => response);
    assert.equal(calls.length, 1);
    assert.equal(result.checks, 'unknown');
    assert.match(result.gaps.join(' '), /rate limit/);
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
  }
  const { calls, result } = await scan(() => null, { signal: AbortSignal.abort() });
  assert.equal(calls.length, 0);
  assert.match(result.gaps.join(' '), /aborted/);
});

test('rejects malformed repository and SHA before contacting GitHub', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  for (const invalid of ['../repo', 'owner/..', 'https://invalid.example', 'owner/repo?secret']) {
    await assert.rejects(collectCI(invalid, sha, { fetchImpl }), /OWNER\/REPO/);
  }
  for (const invalid of ['abc', '../path', sha + '?x', [sha]]) {
    await assert.rejects(collectCI(repo, invalid, { fetchImpl }), /SHA/);
  }
  assert.equal(calls, 0);
});
