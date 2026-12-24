import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectGitHub, loadToken } from '../src/github-connect.mjs';
import { config, sources } from '../src/team-config.mjs';
import { collectActivity } from '../src/activity.mjs';

const env = { GITHUB_MODE: 'hybrid', GITHUB_TOKEN: '', GITHUB_REPOS: 'demo/test,demo/other' };
const github = sources(env);
const token = 'github_pat_' + 'q'.repeat(60);

test('one-use loopback setup checks origin, account, private storage and exact repository set', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'loop-setup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let account = 'wrong';
  const fetchImpl = async (url, opts) => {
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(opts.headers.Authorization, 'Bearer ' + token);
    assert.equal(opts.redirect, 'error');
    return Response.json({ login: account });
  };
  const { url, close } = await connectGitHub({ directory, github }, 'dev', { fetchImpl });
  t.after(close);
  const form = await fetch(url);
  assert.equal(form.headers.get('cache-control'), 'no-store');
  assert.match(await form.text(), /type="password"/);
  const submit = (origin = new URL(url).origin) => fetch(url, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
  assert.equal((await submit('https://other.example')).status, 403);
  assert.match(await (await submit()).text(), /Nothing saved/);
  assert.equal(await loadToken(directory, github), undefined);
  account = 'Dev';
  const result = await (await submit()).text();
  assert.ok(!result.includes(token));
  assert.match(result, /Saved locally/);
  assert.equal((await config({ env, command: 'preview', directory })).token, token);
  assert.equal(await loadToken(directory, [...github].reverse()), token);
  await assert.rejects(loadToken(directory, github.slice(1)), /match/);
  const file = join(directory, 'github.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await chmod(file, 0o644);
  await assert.rejects(loadToken(directory, github), /0600/);
});

test('hybrid PR-only scan never queries default branch for inactive repos', async () => {
  assert.throws(() => sources({ ...env, GITHUB_REPOS: 'demo/test@dev' }));
  const calls = [];
  const result = await collectActivity('demo/test', {
    since: new Date(0), until: new Date(), token, includeCommits: false,
    fetchImpl: async url => { calls.push(new URL(url).pathname); return Response.json([]); },
  });
  assert.deepEqual(calls, ['/repos/demo/test/pulls']);
  assert.deepEqual(result.gaps, []);
});
