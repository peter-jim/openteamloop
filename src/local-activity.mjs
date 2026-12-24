// Read a local snapshot only. The collector has no fetch, checkout or credential path.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { devNull } from 'node:os';

const run = promisify(execFile);
const flags = [
  '--no-pager', '--no-optional-locks', '--no-replace-objects',
  '-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
  '-c', 'log.showSignature=false', '-c', 'protocol.allow=never',
];
const safe = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const shaPattern = /^[a-f0-9]{40}$/;

function reader(directory) {
  // Do not inherit GIT_DIR, GIT_CONFIG_COUNT, GIT_TRACE, tokens or caller-defined helpers.
  const env = {
    PATH: process.env.PATH, LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  };
  return async (args, optional = false) => {
    try {
      const { stdout } = await run('git', [...flags, ...args], {
        cwd: resolve(directory), env, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      if (optional && error.code === 1) return '';
      // Git errors can contain raw remote URLs, local paths and credentials.
      throw new Error('Cannot read local Git snapshot. Check the repository root, origin and Git version.');
    }
  };
}

function matchesOrigin(url, repo) {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/|https:\/\/github\.com(?::443)?\/)([a-z\d][a-z\d-]*\/[a-z\d_.-]+)\/?$/i.exec(url);
  if (!match) return false;
  const slug = match[1].toLowerCase();
  const target = repo.toLowerCase();
  return slug === target || slug === target + '.git';
}

function clean(value, limit) {
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/@|:\/\/|github_pat_|gh[pousr]_|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+|\bsk-[\w-]{10,}/i.test(text)) {
    return '[redacted]';
  }
  return text.length > limit ? text.slice(0, limit).toWellFormed() + '…' : text;
}

export async function collectLocal(repo, { directory, branch, since, until } = {}) {
  if (typeof repo !== 'string' || !safe.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected GitHub repository OWNER/REPO.');
  }
  if (!(since instanceof Date && until instanceof Date && since < until)) {
    throw new Error('Expected a valid [since, until) date window.');
  }
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('Expected a local repository directory.');
  }
  const git = reader(directory);
  if ((await git(['rev-parse', '--show-prefix'])) !== '\n') {
    throw new Error('Expected the local repository root.');
  }
  // Check both stored and effective URLs, including any repository URL rewrites.
  const configured = await git(['config', '--local', '--no-includes', '-z', '--get-all', 'remote.origin.url'], true);
  if (!configured.endsWith('\0') || !matchesOrigin(configured.slice(0, -1), repo)
      || !matchesOrigin((await git(['remote', 'get-url', '--all', 'origin'])).replace(/\n$/, ''), repo)) {
    throw new Error('Local origin must match the requested GitHub repository.');
  }

  if (branch == null) {
    const remoteHead = (await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], true)).trim();
    const localHead = remoteHead || (await git(['symbolic-ref', '--quiet', 'HEAD'], true)).trim();
    branch = localHead.replace(/^refs\/(?:remotes\/origin|heads)\//, '');
  }
  if (typeof branch !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._\/-]{0,254}$/u.test(branch)
      || branch === 'HEAD' || clean(branch, 255) !== branch) throw new Error('Invalid GitHub branch.');
  await git(['check-ref-format', 'refs/heads/' + branch]);
  const lookup = async ref => (await git(['rev-parse', '--verify', '--quiet', '--end-of-options', ref], true)).trim();
  const remote = await lookup('refs/remotes/origin/' + branch);
  const tip = remote || await lookup('refs/heads/' + branch);
  if (!shaPattern.test(tip)) throw new Error('Requested branch is missing from the local snapshot.');

  // --since-as-filter also visits commits behind older, out-of-order parents.
  // Git timestamps have second precision. Recheck the exact millisecond boundaries.
  const start = since.getTime(), end = until.getTime();
  const raw = await git([
    'log', '--no-patch', '--no-textconv', '--no-ext-diff', '--no-show-signature',
    '--no-notes', '--no-decorate', '--no-color', '--encoding=UTF-8',
    '--since-as-filter=@' + Math.floor(start / 1000), '--until=@' + Math.ceil(end / 1000),
    '-z', '--pretty=tformat:%H%x00%ct%x00%an%x00%B', tip, '--',
  ]);
  const fields = raw.split('\0');
  if (fields.pop() !== '' || fields.length % 4) throw new Error('Invalid local Git history.');
  const commits = [];
  for (let i = 0; i < fields.length; i += 4) {
    const sha = fields[i], date = Number(fields[i + 1]) * 1000;
    if (!shaPattern.test(sha) || !Number.isFinite(date)) throw new Error('Invalid local commit metadata.');
    if (date < start || date >= end) continue;
    const author = clean(fields[i + 2], 80) || 'unknown';
    const title = clean(fields[i + 3].split(/[\r\n]/, 1)[0], 160);
    commits.push({ sha, author, title, committedAt: new Date(date).toISOString(), url: 'https://github.com/' + repo + '/commit/' + sha });
  }
  const source = remote ? 'origin 远程跟踪分支' : '本地分支，可能包含未推送提交';
  const gaps = ['仅本机快照（' + source + '），未联网刷新。PR、评审、CI 和部署状态不可见。作者为 Git 署名。'];
  if ((await git(['rev-parse', '--is-shallow-repository'])).trim() === 'true') {
    gaps.push('本机为浅克隆，窗口内可能缺少历史提交。');
  }
  return { repo, branch, commits, pulls: [], reviews: [], gaps };
}
