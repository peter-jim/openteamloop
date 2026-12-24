import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DEPTH = 150;
const MAX_BRANCHES = 64;
const SHA = /^[a-f\d]{40}$/;
const SSH = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes' +
  ' -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=12';

function clean(value, limit) {
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/@|:\/\/|github_pat_|gh[pousr]_|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+|\bsk-[\w-]{10,}/i.test(text)) {
    return '[redacted]';
  }
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text;
}

function gitClient(cwd, repo) {
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    LC_ALL: 'C', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'ssh', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: SSH, GIT_SSH_VARIANT: 'ssh', SSH_ASKPASS_REQUIRE: 'never',
  };
  const url = 'git@github.com:' + repo + '.git';
  const flags = [
    '--no-pager', '--no-replace-objects', '-c', 'core.hooksPath=' + devNull,
    '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'gc.auto=0',
    '-c', 'remote.origin.url=' + url,
  ];
  return async (...args) => {
    const { stdout } = await run('git', [...flags, ...args], {
      cwd, env, timeout: 45000, maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  };
}

async function refresh(cwd, git) {
  let created = false;
  try {
    await mkdir(cwd, { mode: 0o700 });
    created = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!(await lstat(cwd)).isDirectory()) throw new Error();
  await chmod(cwd, 0o700);
  if (created) await git('init', '--bare', '--quiet', '--template=', '--initial-branch=main', '.');

  // Reject includes, URL rewrites and extra remotes in an existing cache.
  if (!(await lstat(resolve(cwd, 'config'))).isFile()) throw new Error();
  const keys = await git('config', '--file', 'config', '--no-includes', '--name-only', '--list', '-z');
  if (keys.split('\0').some(key => key &&
    !/^(?:core\.(?:repositoryformatversion|filemode|bare|ignorecase|precomposeunicode)|remote\.origin\.(?:promisor|partialclonefilter)|extensions\.partialclone)$/.test(key))) throw new Error();
  if ((await git('rev-parse', '--is-bare-repository')).trim() !== 'true') throw new Error();
  // Only commit objects. Never check out a worktree or fall back to stale refs.
  try {
    await git('fetch', '--atomic', '--no-tags', '--prune', '--no-recurse-submodules',
      '--no-auto-maintenance', '--no-write-fetch-head', '--depth=' + DEPTH, '--filter=tree:0',
      'origin', '+refs/heads/*:refs/remotes/origin/*');
  } catch (error) {
    // Some Git versions fail a depth-limited fetch against an unborn HEAD.
    // Confirm zero remote heads independently. Never read cached refs here.
    if (!error.killed && !error.stderr?.trim() && (await git('ls-remote', '--heads', 'origin')) === '') return '';
    throw error;
  }
  return git('for-each-ref', '--sort=-committerdate',
    '--format=%(committerdate:unix)%00%(objectname)%00%(refname:strip=3)', 'refs/remotes/origin/');
}

async function history(git, cwd, repo, refs, start, end) {
  const gaps = ['SSH 仅同步提交，PR、评审和 CI 不可见。作者来自 Git 署名。'];
  const branches = [], membership = new Map();
  for (const line of refs.split('\n').filter(Boolean)) {
    const [seconds, sha, name] = line.split('\0');
    if (!SHA.test(sha) || !name || !Number.isFinite(Number(seconds))) throw new Error();
    if (Number(seconds) * 1000 < end - 14 * 86400000 || /^archived?(?:[\/._-]|$)/i.test(name)) continue;
    if (branches.length === MAX_BRANCHES) {
      gaps.push('活跃分支超过 ' + MAX_BRANCHES + ' 个，仅扫描最近的 ' + MAX_BRANCHES + ' 个。');
      break;
    }
    const branch = clean(name, 128);
    branches.push(branch);
    if (!membership.has(sha)) membership.set(sha, new Set());
    membership.get(sha).add(branch);
  }
  const report = { repo, branch: branches.join(', ') || '近 14 天无活跃分支', commits: [], pulls: [], reviews: [], gaps };
  if (!branches.length) return report;

  let shallow = new Set();
  try {
    shallow = new Set((await readFile(resolve(cwd, 'shallow'), 'utf8')).split('\n'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Visit children before parents so shared history inherits every branch,
  // including behind merges and out-of-order commit timestamps.
  const raw = await git('log', '--topo-order', '--no-patch', '--no-notes', '--no-show-signature',
    '--no-decorate', '--no-color', '--encoding=UTF-8', '-z',
    '--pretty=tformat:%H%x00%ct%x00%an%x00%ae%x00%P%x00%B', ...membership.keys(), '--');
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.length % 6) throw new Error();
  const found = [];
  let truncated = false;
  for (let i = 0; i < fields.length; i += 6) {
    const [sha, seconds, name, email, parents, message] = fields.slice(i, i + 6);
    const time = Number(seconds) * 1000;
    const names = membership.get(sha);
    if (!SHA.test(sha) || !Number.isFinite(time) || !names) throw new Error();
    for (const parent of parents.split(' ').filter(Boolean)) {
      if (!membership.has(parent)) membership.set(parent, new Set());
      for (const branch of names) membership.get(parent).add(branch);
    }
    membership.delete(sha);
    if (time >= start && shallow.has(sha)) truncated = true;
    if (time < start || time >= end) continue;
    const user = /^(?:\d+\+)?([a-z\d-]+(?:\[bot\])?)@users\.noreply\.github\.com$/i.exec(email);
    const author = clean(user?.[1] || name, 80) || 'unknown';
    const title = clean(message.split(/[\r\n]/, 1)[0], 160);
    found.push({ time, commit: {
      sha, branch: [...names].join(', '), committedAt: new Date(time).toISOString(), title, author, url: 'https://github.com/' + repo + '/commit/' + sha,
    } });
  }
  if (truncated) gaps.push('已到 ' + DEPTH + ' 层历史边界，可能遗漏窗口内更早的提交。');
  report.commits = found.sort((a, b) => b.time - a.time).map(row => row.commit);
  return report;
}

export async function collectSSH(repo, { directory, since, until } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected GitHub repository OWNER/REPO.');
  }
  if (!(since instanceof Date && until instanceof Date && since < until)) {
    throw new Error('Expected a valid [since, until) date window.');
  }
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('Expected a cache directory.');
  }
  const cache = createHash('sha256').update(repo.toLowerCase()).digest('hex') + '.git';
  const cwd = resolve(directory, cache);
  const git = gitClient(cwd, repo);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const refs = await refresh(cwd, git);
    return await history(git, cwd, repo, refs, since.getTime(), until.getTime());
  } catch {
    // SSH and Git errors can include identities, local paths and remote data.
    throw new Error('GitHub SSH 同步失败，请检查密钥、主机指纹、仓库权限和缓存目录。');
  }
}
