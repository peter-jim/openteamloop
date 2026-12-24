import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSSH } from '../src/ssh-activity.mjs';

const repo = 'demo-shop/catalog';
const since = new Date('2026-04-01T00:00:00Z');
const until = new Date('2026-04-02T00:00:00Z');
const recent = '2026-04-01T11:00:00Z';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'loop ssh '));
  const origin = join(root, 'origin.git');
  const directory = join(root, 'cache');
  const original = { PATH: process.env.PATH, GIT_DIR: process.env.GIT_DIR, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  t.after(async () => {
    for (const [k, v] of Object.entries(original)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { force: true, recursive: true });
  });
  const env = {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_EMAIL: 'secret@example.invalid', GIT_COMMITTER_EMAIL: 'secret@example.invalid',
    GIT_AUTHOR_NAME: 'Example Author', GIT_COMMITTER_NAME: 'Example Committer',
    GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
  };
  const git = (cwd, args, input = '') => execFileSync('git', ['-c', 'core.hooksPath=' + devNull, ...args], {
    cwd, encoding: 'utf8', input, env, stdio: 'pipe',
  }).trim();
  git(root, ['init', '--bare', '--quiet', '--initial-branch=main', origin]);
  git(origin, ['config', 'uploadpack.allowFilter', 'true']);
  const blob = git(origin, ['hash-object', '-w', '--stdin'], 'Private code');
  const tree = git(origin, ['mktree'], '100644 blob ' + blob + '\tprivate.txt\n');
  function ref(branch, sha) {
    git(origin, sha ? ['update-ref', 'refs/heads/' + branch, sha] : ['update-ref', '-d', 'refs/heads/' + branch]);
  }
  function commit(branch, msg, parent, date = recent, email = 'secret@example.invalid', name = 'Example Author') {
    Object.assign(env, { GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_NAME: name, GIT_COMMITTER_DATE: date });
    const sha = git(origin, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', msg]);
    ref(branch, sha);
    return sha;
  }
  // Replace only SSH transport. Real Git negotiates filters, depth and pruning
  // against a temporary local upload-pack. This test makes no network calls.
  await writeFile(join(root, 'ssh'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (process.env.GITHUB_TOKEN || args.some(a => a.includes('HostName=')) || !args.includes('BatchMode=yes') ||
  !args.includes('StrictHostKeyChecking=yes') || !args.includes('git@github.com') ||
  args.at(-1) !== "git-upload-pack 'demo-shop/catalog.git'") process.exit(7);
const result = spawnSync('git', ['upload-pack', __dirname + '/origin.git'], {
  stdio: 'inherit', env: { PATH: process.env.PATH, GIT_PROTOCOL: process.env.GIT_PROTOCOL, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});
process.exit(result.status ?? 8);
`, { mode: 0o700 });
  process.env.PATH = root + ':' + process.env.PATH;
  process.env.GIT_DIR = join(root, 'must-not-use');
  process.env.GITHUB_TOKEN = 'private-secret';
  return {
    origin, directory, commit, ref, git,
    collect: () => collectSSH(repo, { directory, since, until }),
  };
}

test('SSH sync reads commits only and deduplicates branches across refreshed snapshots', async t => {
  const { origin, directory, commit, ref, collect, git } = await fixture(t);
  const root = commit('main', 'Old', null, '2025-01-01T00:00:00Z');
  ref('inactive', root);
  const shared = commit('main', 'Shared\nPrivate body', root, since.toISOString(), '123+writer@users.noreply.github.com');
  const tip = commit('main', 'Main tip', shared);
  commit('main', 'At end', tip, until.toISOString());
  const feature = commit('feature/ui', 'New UI', shared);
  commit('archive/past', 'Archived', shared);
  const result = await collect();
  assert.equal(result.branch, 'main, feature/ui');
  assert.deepEqual(result.pulls, []);
  assert.deepEqual(result.reviews, []);
  assert.equal(result.commits.length, 3);
  assert.equal(result.gaps.length, 1);
  assert.match(result.gaps[0], /SSH.*PR.*CI/);
  assert.deepEqual(result.commits.find(c => c.sha === shared), {
    sha: shared, committedAt: since.toISOString(), title: 'Shared', author: 'writer', branch: 'main, feature/ui',
    url: 'https://github.com/' + repo + '/commit/' + shared,
  });
  assert.equal(result.commits.find(c => c.sha === feature).author, 'Example Author');
  assert.doesNotMatch(JSON.stringify(result), /@|Private body|private-secret|Archived|At end|inactive/);
  const [name] = await readdir(directory);
  assert.match(name, /^[a-f0-9]{64}\.git$/);
  const cache = join(directory, name);
  assert.equal((await stat(cache)).mode & 0o777, 0o700);
  assert.equal(git(cache, ['rev-parse', '--is-bare-repository']), 'true');
  assert.doesNotMatch(git(cache, ['cat-file', '--batch-check=%(objecttype)', '--batch-all-objects']), /blob|tree/);
  ref('feature/ui', null);
  const updated = await collect();
  assert.equal(updated.branch, 'main');
  assert.ok(!updated.commits.some(c => c.sha === feature));
  await rename(origin, origin + '.offline');
  await assert.rejects(collect(), err => /SSH 同步失败/.test(err.message) && !/origin|private|cache/.test(err.message));
});

test('SSH output hides private email addresses and handles an empty remote', async t => {
  const { collect, commit } = await fixture(t);
  const empty = await collect();
  assert.deepEqual(empty.commits, []);
  commit('main', 'Update private@example.invalid', null, recent, 'secret@example.invalid', 'person@example.invalid');
  commit('dev', 'token = private', null, recent, 'bot[bot]@users.noreply.github.com');
  const result = await collect();
  assert.equal(result.commits.length, 2);
  assert.ok(result.commits.some(c => c.author === 'bot[bot]'));
  assert.doesNotMatch(JSON.stringify(result), /private|secret|person|@/);
});

test('SSH collector rejects unsafe slugs, bad windows and cache URL rewrites', async t => {
  const { directory, collect, commit, git } = await fixture(t);
  for (const slug of ['../catalog', 'org/..', 'org/%2f', 'git@invalid.example:org/private', 'org/name;false']) {
    await assert.rejects(collectSSH(slug, { directory, since, until }), /OWNER/);
  }
  await assert.rejects(collectSSH(repo, { directory, since: until, until }), /window/);
  commit('main', 'Test');
  await collect();
  const [name] = await readdir(directory);
  git(join(directory, name), ['config', 'url.ssh://invalid.example/.insteadOf', 'git@github.com:']);
  await assert.rejects(collect(), /SSH 同步失败/);
});

test('SSH collector labels a real shallow boundary reached within the window', async t => {
  const { origin, git, collect } = await fixture(t);
  const stamp = Date.parse(recent) / 1000;
  const lines = Array.from({ length: 151 }, (_, i) => [
    'commit refs/heads/main',
    'committer Writer <secret@example.invalid> ' + (stamp + i) + ' +0000',
    'data 4', 'Test', '',
  ].join('\n'));
  git(origin, ['fast-import', '--quiet'], lines.join('\n') + '\ndone\n');
  const report = await collect();
  assert.equal(report.commits.length, 150);
  assert.match(report.gaps.join(' '), /150.*历史边界/);
});
