// One bounded, read-only GitHub scan. Branch selection applies to the commit
// stream only. A PR update is evidence about the PR, not about its author.
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
const MAX_REQUESTS = 30;
const MAX_REVIEW_LOOKUPS = 15;
const MAX_SNAPSHOTS = 5;
const SHA = /^[a-f0-9]{40}$/i;
const isId = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;

function client(repo, token, fetchImpl, signal, gaps) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenTeamLoop' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let remaining = MAX_REQUESTS;
  let stopped = false;

  async function get(path, label, query = {}) {
    if (stopped) return;
    if (signal?.aborted || !remaining) {
      stopped = true;
      gaps.add(signal?.aborted ? 'GitHub scan aborted.' : 'GitHub request limit reached (' + MAX_REQUESTS + ').');
      return;
    }
    remaining--;
    const url = new URL('https://api.github.com/repos/' + repo + '/' + path);
    url.search = new URLSearchParams(query);
    const timeout = AbortSignal.timeout(12000);
    let response;
    try {
      response = await fetchImpl(url.href, {
        method: 'GET', headers, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const header = name => response.headers?.get?.(name);
      let secondaryLimit = false;
      if (response.status === 403 && header('x-ratelimit-remaining') !== '0') {
        secondaryLimit = header('retry-after') != null;
        if (!secondaryLimit) {
          const error = await response.json?.().catch(() => null);
          secondaryLimit = /rate limit|abuse detection/i.test(error?.message);
        }
      }
      if (response.status === 429 || header('x-ratelimit-remaining') === '0' || secondaryLimit) {
        stopped = true;
        gaps.add('GitHub rate limit reached. Further requests skipped.');
      }
      if (!response.ok) throw new Error();
      return { data: await response.json(), next: /rel="next"/i.test(header('link') ?? '') };
    } catch {
      // Do not echo fetch errors, request headers or upstream error bodies.
      const reason = Number.isInteger(response?.status) && !response.ok
        ? 'HTTP ' + response.status : 'network or response error';
      gaps.add(label + ' unavailable (' + reason + ').');
    }
  }

  async function list(path, label, query = {}, { key, done } = {}) {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await get(path, label, { ...query, page, per_page: PAGE_SIZE });
      if (!result) break;
      const items = key ? result.data?.[key] : result.data;
      if (!Array.isArray(items)) {
        gaps.add(label + ' returned an invalid response.');
        break;
      }
      rows.push(...items);
      if (done?.(items) || !items.length) break;
      // Use Link only as a flag. Build each new URL from the original repo.
      if (!result.next && !(key && result.data.total_count > rows.length)) break;
      if (page === MAX_PAGES) gaps.add(label + ' truncated at ' + MAX_PAGES + ' pages.');
    }
    return rows;
  }
  return { get, list };
}

function plain(value, token, limit) {
  if (typeof value !== 'string') return '';
  let text = token ? value.replaceAll(token, '[redacted]') : value;
  text = text.replace(/(?:`{3}|~{3})[\s\S]*?(?:`{3}|~{3}|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ').replace(/^[+-].*$/gm, ' ')
    .replace(/https?:\/\/\S+|\S{1,128}@\S+/gi, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/github_pat_|gh[pousr]_|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+/i.test(text)) {
    return '[redacted]';
  }
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function checkSummary(runs, within) {
  const counts = new Map();
  for (const run of runs) {
    // A rerun tomorrow must not turn today's build green.
    if (!within(run?.completed_at ?? run?.started_at)) continue;
    const result = run.completed_at ? run.conclusion : 'pending';
    const state = /^(success|failure|neutral|cancelled|skipped|timed_out|action_required|stale|startup_failure|pending)$/.test(result)
      ? result : 'unknown';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, count]) => count + ' ' + state).join(', ') || 'unknown';
}

export async function collectActivity(repo, { since, until, branch, token, fetchImpl = fetch, signal } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected GitHub repository OWNER/REPO.');
  }
  if (!(since instanceof Date && until instanceof Date && since < until)) {
    throw new Error('Expected a valid [since, until) date window.');
  }
  const refs = Array.isArray(branch) ? [...new Set(branch)] : branch == null ? [] : [branch];
  if (refs.some(ref => typeof ref !== 'string' || !ref.trim() || /[\p{Cc}\p{Cf}]/u.test(ref))) {
    throw new Error('Invalid GitHub branch.');
  }
  const start = since.getTime(), end = until.getTime();
  const within = date => timestamp(date) >= start && timestamp(date) < end;
  const gaps = new Set();
  const { get, list } = client(repo, token, fetchImpl, signal, gaps);
  const base = 'https://github.com/' + repo;
  const login = user => typeof user?.login === 'string' && /^[a-z\d_-]+(?:\[bot\])?$/i.test(user.login)
    && !(token && user.login.includes(token)) ? user.login : 'unknown';
  const commits = new Map(), candidates = new Map(), reviews = new Map(), pulls = [];

  async function collectCommits(ref, index) {
    const label = refs.length > 1 ? 'Commits on branch #' + (index + 1) : 'Commits';
    const rows = await list('commits', label, {
      since: since.toISOString(), until: until.toISOString(), ...(ref ? { sha: ref } : {}),
    });
    const seen = new Set();
    for (const row of rows) {
      const date = row?.commit?.committer?.date;
      if (!SHA.test(row?.sha) || !Number.isFinite(timestamp(date))) {
        gaps.add('Skipped malformed commit metadata.');
      } else if (within(date) && !seen.has(row.sha)) {
        seen.add(row.sha);
        // Shared history should count once even if several branches contain it.
        const existing = commits.get(row.sha);
        if (existing) existing.branch += ', ' + ref;
        else commits.set(row.sha, {
          sha: row.sha, committedAt: new Date(date).toISOString(), branch: ref ?? 'default', author: login(row.author), url: base + '/commit/' + row.sha,
          title: plain(row.commit.message?.split?.(/[\r\n]/)[0], token, 160),
        });
      }
    }
  }
  await collectCommits(refs[0], 0);

  // GitHub sorts by the *latest* update, which can be after the requested day.
  // Keep those candidates to recover earlier opening, merge and review events.
  const raw = await list('pulls', 'PR list',
    { state: 'all', sort: 'updated', direction: 'desc' },
    { done: page => page.some(pr => timestamp(pr?.updated_at) < start) });
  for (let i = 1; i < refs.length; i++) await collectCommits(refs[i], i);
  for (const pr of raw) {
    if (!isId(pr?.number) || !Number.isFinite(timestamp(pr.updated_at))) {
      gaps.add('Skipped malformed PR metadata.');
    } else if (timestamp(pr.updated_at) >= start && !(timestamp(pr.created_at) >= end)) {
      candidates.set(pr.number, pr);
    }
  }
  const priority = pr => within(pr.merged_at) || within(pr.created_at) ? 0 : within(pr.updated_at) ? 1 : 2;
  const ordered = [...candidates.values()].sort((a, b) => priority(a) - priority(b));
  if (ordered.length > MAX_REVIEW_LOOKUPS) gaps.add('Reviews limited to ' + MAX_REVIEW_LOOKUPS + ' PRs.');
  for (const [index, pr] of ordered.entries()) {
    const number = pr.number, url = base + '/pull/' + number;
    const title = plain(pr.title, token, 160);
    const opened = within(pr.created_at), merged = within(pr.merged_at), updated = within(pr.updated_at);
    const closed = within(pr.closed_at);
    let reviewed = false;
    if (index < MAX_REVIEW_LOOKUPS) {
      const entries = await list('pulls/' + number + '/reviews', '#' + number + ' reviews');
      for (const review of entries) {
        if (!isId(review?.id) || !within(review.submitted_at) ||
            !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED'].includes(review.state)) continue;
        reviewed = true;
        reviews.set(review.id, {
          number, title, author: login(review.user), state: review.state,
          url: url + '#pullrequestreview-' + review.id,
        });
      }
    }
    if (!(opened || merged || updated || closed || reviewed)) continue;
    let mergedBy = 'unknown';
    if (merged) {
      const detail = pr.merged_by ? pr : (await get('pulls/' + number, '#' + number + ' merger'))?.data;
      mergedBy = login(detail?.merged_by);
    }
    pulls.push({
      number, title, url, author: login(pr.user), opened, merged, mergedBy, updated,
      state: merged ? 'merged' : closed ? 'closed' : updated && pr.state === 'open' ? 'open' : 'unknown',
      description: updated ? plain(pr.body, token, 320) : '', checks: 'unknown', files: [],
    });
  }

  // Spend the remaining request budget on snapshots only after event discovery.
  const snapshots = pulls.filter(pr => pr.updated);
  if (snapshots.length > MAX_SNAPSHOTS) gaps.add('Files and checks limited to ' + MAX_SNAPSHOTS + ' PRs.');
  for (const pull of snapshots.slice(0, MAX_SNAPSHOTS)) {
    const id = pull.number, sha = candidates.get(id).head?.sha;
    const files = await list('pulls/' + id + '/files', '#' + id + ' files');
    // Keep change-volume evidence without forwarding patch text or raw code.
    pull.files = files.filter(file => typeof file?.filename === 'string' &&
      !/(^\/|(?:^|\/)\.\.(?:\/|$))/.test(file.filename))
      .sort((a, b) => (b.changes || 0) - (a.changes || 0)).slice(0, 5)
      .map(file => plain(file.filename, token, 180)).filter(Boolean);
    if (!SHA.test(sha)) {
      gaps.add('#' + id + ' missing a valid head SHA.');
      continue;
    }
    const runs = await list('commits/' + sha + '/check-runs', '#' + id + ' checks',
      { filter: 'all' }, { key: 'check_runs' });
    pull.checks = checkSummary(runs, within);
  }

  return {
    repo, branch: refs.join(', ') || 'default', commits: [...commits.values()],
    pulls, reviews: [...reviews.values()], gaps: [...gaps],
  };
}
