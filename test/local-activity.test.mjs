import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { devNull, tmpdir } from 'node:os';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { collectLocal } from '../src/local-activity.mjs';

const repo = 'demo-shop/catalog';
const since = new Date('2026-04-01T00:00:00Z');
const until = new Date('2026-04-02T00:00:00Z');
const recent = '2026-04-01T11:00:00Z';

async function fixture(t, origin = 'https://github.com/demo-shop/catalog.git') {
  const directory = await mkdtemp(join(tmpdir(), 'loop local '));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const env = {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_EMAIL: 'example@example.invalid',
    GIT_AUTHOR_NAME: 'Example Author', GIT_COMMITTER_NAME: 'Example Committer',
    GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
  };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=' + devNull, ...args], {
    cwd: directory, encoding: 'utf8', env,
  }).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('remote', 'add', 'origin', origin);
  function commit(msg, date = recent, name = 'Example Author') {
    env.GIT_AUTHOR_NAME = name;
    env.GIT_COMMITTER_DATE = date;
    git('commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', msg);
    return git('rev-parse', 'HEAD');
  }
  return {
    directory, git, commit,
    collect: (extra = {}) => collectLocal(repo, { directory, branch: 'main', since, until, ...extra }),
  };
}

test('local history uses committer [since, until), not author date or commit body', async t => {
  const { collect, commit } = await fixture(t);
  commit('Before', '2026-03-31T23:59:59Z');
  const start = commit('At start\nPrivate second line', since.toISOString());
  const mid = commit('Middle');
  commit('At end', until.toISOString());
  const report = await collect();
  assert.equal(report.repo, repo);
  assert.equal(report.branch, 'main');
  assert.deepEqual(report.pulls, []);
  assert.deepEqual(report.reviews, []);
  assert.match(report.gaps[0], /仅本机快照.*本地分支.*PR.*CI/);
  assert.deepEqual(report.commits.map(c => c.sha), [mid, start]);
  assert.deepEqual(report.commits[1], {
    sha: start, committedAt: since.toISOString(), title: 'At start', author: 'Example Author',
    url: 'https://github.com/demo-shop/catalog/commit/' + start,
  });
  assert.deepEqual((await collect({ since: new Date(since.getTime() + 1) })).commits.map(c => c.sha), [mid]);
  assert.deepEqual((await collect({ since: new Date('2026-04-01T23:00:00Z') })).commits, []);
});

test('remote-tracking snapshot outranks local tips, including the default remote branch', async t => {
  const { collect, commit, git } = await fixture(t, 'git@github.com:Demo-Shop/Catalog.git');
  const shared = commit('Tracked');
  git('update-ref', 'refs/remotes/origin/main', shared);
  git('update-ref', 'refs/remotes/origin/release/ui', shared);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/ui');
  const local = commit('Local work only');
  const report = await collect();
  assert.deepEqual(report.commits.map(c => c.sha), [shared]);
  assert.match(report.gaps[0], /远程跟踪/);
  assert.equal((await collect({ branch: undefined })).branch, 'release/ui');
  assert.equal(git('rev-parse', 'HEAD'), local);
});

test('explicit SSH URLs work and sensitive authors and titles are suppressed', async t => {
  const { collect, commit } = await fixture(t, 'ssh://git@github.com:22/demo-shop/catalog');
  commit('Authorization: Bearer do-not-display', recent, 'private@example.invalid');
  commit('Update contact private@example.invalid');
  commit('Do not forward ghp_fictional');
  const result = await collect({ branch: undefined });
  assert.equal(result.commits.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /@|private|Bearer|do-not-display|ghp_/);
});

test('origin mismatch, credentials, multiple URLs and URL rewrites fail without exposing config', async t => {
  const { collect, commit, git, directory } = await fixture(t);
  commit('Test origin');
  for (const url of [
    'https://github.com/demo-shop/other.git', 'https://github.com.invalid/demo-shop/catalog.git',
    'https://private:pretend@github.com/demo-shop/catalog', 'https://github.com/demo-shop/catalog/../other',
    'git@invalid.example:demo-shop/catalog', 'file:///private/demo-shop/catalog.git',
  ]) {
    git('config', 'remote.origin.url', url);
    await assert.rejects(collect(), err => /origin/.test(err.message) && !/private|pretend|other|invalid/.test(err.message));
  }
  git('config', 'remote.origin.url', 'https://github.com/demo-shop/catalog');
  git('config', '--add', 'remote.origin.url', 'https://github.com/demo-shop/other.git');
  await assert.rejects(collect(), /origin/);
  git('config', '--replace-all', 'remote.origin.url', 'https://github.com/demo-shop/catalog');
  git('config', 'url.https://invalid.example/.insteadOf', 'https://github.com/');
  await assert.rejects(collect(), /origin/);
  const nested = join(directory, 'sub');
  await mkdir(nested);
  await assert.rejects(collect({ directory: nested }), /root/);
});

test('rejects unsafe refs and dates, missing branches and invalid repo slugs', async t => {
  const { collect, commit, directory } = await fixture(t);
  commit('Unchanged');
  for (const branch of ['--all', 'main;false', 'main~0', 'main..other', 'main\n', 'main@{0}', 'missing']) {
    await assert.rejects(collect({ branch }));
  }
  await assert.rejects(collect({ since: until }), /window/);
  await assert.rejects(collectLocal('demo-shop/..', { directory, since, until }), /OWNER/);
});
