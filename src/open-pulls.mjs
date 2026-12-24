import { collectCI, githubReader } from './ci-evidence.mjs';

// Current open work has no time cutoff. A quiet PR can still need a decision.
const MAX_DETAILS = 12;
const MAX_REQUESTS = 50;
const positive = value => Number.isSafeInteger(value) && value > 0;
const validSha = value => typeof value === 'string' && /^[a-f\d]{40}$/i.test(value);
const credential = /github_pat_|gh[pousr]_|\bsk-[\w-]{10,}|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+/i;

function text(value, token, limit = 160) {
  if (typeof value !== 'string') return '';
  if (token && value.includes(token)) return '[redacted]';
  const clean = value.replace(/<!--[^]*?(?:-->|$)/g, ' ')
    .replace(/(?:`{3}|~{3})[\s\S]*?(?:`{3}|~{3}|$)/g, ' ')
    .replace(/https?:\/\/\S+|\S{1,128}@\S+/gi, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (credential.test(clean) || (token && clean.includes(token))) return '[redacted]';
  return clean.length > limit ? clean.slice(0, limit).toWellFormed() + '…' : clean;
}

function login(value, token) {
  return typeof value === 'string' && /^[a-z\d_-]{1,100}(?:\[bot\])?$/i.test(value) &&
    text(value, token) === value ? value : 'unknown';
}

function requested(pr, token) {
  if (!Array.isArray(pr.requested_reviewers) && !Array.isArray(pr.requested_teams)) return null;
  const reviewers = Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers : [];
  const teams = Array.isArray(pr.requested_teams) ? pr.requested_teams : [];
  return [...new Set([
    ...reviewers.map(user => login(user?.login, token)),
    ...teams.map(team => 'team/' + login(team?.slug, token)),
  ])];
}

function pendingChanges(rows, token) {
  // GitHub returns reviews chronologically. A comment is not a new decision.
  // Only a later decision by the same account can supersede its objection.
  const latest = new Map();
  for (const review of rows) {
    if (review?.state === 'PENDING' || review?.state === 'COMMENTED') continue;
    if (!['CHANGES_REQUESTED', 'APPROVED', 'DISMISSED'].includes(review?.state)) return null;
    const author = login(review.user?.login, token);
    if (author === 'unknown') return null;
    const key = author.toLowerCase();
    const previous = latest.get(key);
    const time = Date.parse(review.submitted_at);
    if (previous && time < previous.time) continue;
    latest.set(key, { author, time, state: review.state });
  }
  return [...latest.values()].filter(item => item.state === 'CHANGES_REQUESTED').map(item => item.author);
}

function checks(runs) {
  const counts = new Map();
  for (const run of runs) {
    const raw = run?.conclusion || run?.status;
    const state = /^(success|failure|neutral|cancelled|skipped|timed_out|action_required|stale|startup_failure|queued|in_progress|pending)$/.test(raw)
      ? raw : 'unknown';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, count]) => count + ' ' + state).join(', ') || 'unknown';
}

function snapshot(repo, pr, token, now) {
  const stamp = Date.parse(pr.updated_at);
  return {
    number: pr.number, title: text(pr.title, token), url: 'https://github.com/' + repo + '/pull/' + pr.number,
    author: login(pr.user?.login, token), draft: typeof pr.draft === 'boolean' ? pr.draft : null,
    updatedAt: Number.isFinite(stamp) && stamp <= now.getTime() ? new Date(stamp).toISOString() : 'unknown',
    head: text(pr.head?.ref, token) || 'unknown', base: text(pr.base?.ref, token) || 'unknown',
    checks: 'unknown', conflict: pr.mergeable_state === 'dirty' ? true :
      typeof pr.mergeable === 'boolean' ? !pr.mergeable : null,
    changesRequested: null, requestedReviewers: requested(pr, token), files: null,
    description: text(pr.body, token, 320),
  };
}

export async function collectOpenPulls(repo, { token, fetchImpl = fetch, signal, now = new Date() } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected GitHub repository OWNER/REPO.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid snapshot date.');
  const gaps = new Set(), open = new Map();
  const reader = githubReader(repo, { token, fetchImpl, signal, limit: MAX_REQUESTS, gaps });
  const ci = new Map();
  const { get, list } = reader;
  const result = await list('pulls', 'Open PR list', { state: 'open', sort: 'updated', direction: 'asc' });
  for (const row of result.rows) {
    if (!positive(row?.number)) gaps.add('Skipped malformed PR metadata.');
    else if (row.state !== 'closed') open.set(row.number, row);
  }

  // Preserve every listed PR, including drafts and stale items. Spend the
  // detail budget on reviewable PRs first, oldest updates first within each group.
  const ordered = [...open.values()].sort((a, b) => Number(a.draft === true) - Number(b.draft === true));
  if (ordered.length > MAX_DETAILS) gaps.add('Open PR details limited to ' + MAX_DETAILS + ' PRs.');
  const pulls = [];
  for (const [index, row] of ordered.entries()) {
    if (index >= MAX_DETAILS) {
      pulls.push(snapshot(repo, row, token, now));
      continue;
    }
    const id = row.number, path = 'pulls/' + id, label = '#' + id;
    const detail = await get(path, label + ' PR metadata');
    let pr = row;
    if (detail) {
      const data = detail.data;
      if (!data || typeof data !== 'object' || Array.isArray(data) || (data.number != null && data.number !== id)) {
        gaps.add(label + ' invalid PR metadata.');
      } else {
        if (data.state === 'closed' || data.merged === true) continue;
        pr = { ...row, ...data, number: id };
      }
    }
    const pull = snapshot(repo, pr, token, now);
    const reviews = await list(path + '/reviews', label + ' reviews');
    if (reviews.complete) {
      pull.changesRequested = pendingChanges(reviews.rows, token);
      if (pull.changesRequested == null) gaps.add(label + ' incomplete reviewer metadata.');
    }
    const sha = pr.head?.sha;
    if (validSha(sha) && token?.startsWith('github_pat_')) {
      if (!ci.has(sha)) ci.set(sha, await collectCI(repo, sha, { reader, token, label }));
      pull.checks = ci.get(sha).checks;
    } else if (validSha(sha)) {
      const runs = await list('commits/' + sha + '/check-runs', label + ' checks', { filter: 'latest' }, { key: 'check_runs' });
      if (runs.complete) pull.checks = checks(runs.rows);
    } else {
      gaps.add(label + ' missing a valid head SHA.');
    }
    const files = await list(path + '/files', label + ' files');
    if (files.complete || files.rows.length) {
      pull.files = files.rows.filter(file => typeof file?.filename === 'string' &&
        !/(^\/|(?:^|\/)\.\.(?:\/|$))/.test(file.filename))
        .map(file => text(file.filename, token, 240)).filter(Boolean);
    }
    pulls.push(pull);
  }
  return { repo, pulls, gaps: [...gaps] };
}
