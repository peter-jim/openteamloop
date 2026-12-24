import { pathToFileURL } from 'node:url';

const MAX_PULLS = 10;
const MAX_PAGES = 3;
const PAGE_SIZE = 100;
const USAGE = 'Usage: node src/github.mjs OWNER/REPO [--hours 24]';

// Keep credentials on the fixed API origin, even if a repository moved.
function githubClient(repo, token, fetchImpl, gaps) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenTeamLoop' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let rateLimited = false;
  return async function list(path, label, { query = {}, key, until, required = false } = {}) {
    if (rateLimited) {
      gaps.add('Further requests skipped after GitHub rate limit.');
      return [];
    }
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL('https://api.github.com/repos/' + repo + '/' + path);
      url.search = new URLSearchParams({ ...query, per_page: PAGE_SIZE, page });
      let response, items, total;
      try {
        response = await fetchImpl(url.href, {
          method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        items = key ? data?.[key] : data;
        if (!Array.isArray(items)) throw new Error();
        total = key && data.total_count;
      } catch {
        // Never echo upstream bodies, fetch errors, or the request headers.
        const reason = Number.isInteger(response?.status) && !response.ok
          ? 'HTTP ' + response.status : 'network or response error';
        rateLimited = response?.status === 429 ||
          (response?.status === 403 && response.headers?.get?.('x-ratelimit-remaining') === '0');
        const hint = rateLimited ? ' GitHub rate limit reached. Retry after reset.' : '';
        const message = label + ' unavailable on page ' + page + ' (' + reason + ')' + hint;
        if (required && page === 1) throw new Error(message);
        gaps.add(message);
        break;
      }
      rows.push(...items);
      if (until?.(rows)) break;
      // Consume only the next-page signal. Never fetch an arbitrary Link URL.
      const link = response.headers?.get?.('link');
      const next = link ? /rel="next"/i.test(link)
        : total != null ? rows.length < total : items.length === PAGE_SIZE;
      if (!next || items.length === 0) break;
      if (page === MAX_PAGES) gaps.add(label + ' truncated at ' + MAX_PAGES + ' pages');
    }
    return rows;
  };
}

function snippet(value, token, limit = 160) {
  let text = String(value ?? '');
  if (token) text = text.replaceAll(token, '[redacted]');
  text = text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/github_pat_|gh[pousr]_|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+/i.test(text)) {
    text = '[redacted]';
  }
  // Inline code keeps untrusted Markdown from becoming a link, image or heading.
  return '`' + (text.length > limit ? text.slice(0, limit) + '…' : text || '—')
    .replaceAll('`', 'ˋ') + '`';
}

function changes(files, token) {
  const sorted = [...files].sort((a, b) => (b.changes ?? 0) - (a.changes ?? 0));
  const lines = [];
  for (const file of sorted.slice(0, 3)) {
    lines.push('  - ' + snippet(file.filename, token) + ' +' + (Number(file.additions) || 0)
      + ' / −' + (Number(file.deletions) || 0));
    if (/\.env\b|\.pem$|\.key$|credentials|secrets?|id_rsa/i.test(file.filename)) continue;
    const patch = String(file.patch ?? '').split('\n').filter(line => /^[+-]/.test(line));
    for (const line of patch.slice(0, 2)) lines.push('    - ' + snippet(line, token, 120));
  }
  return lines;
}

function checkSummary(runs) {
  const counts = new Map();
  for (const run of runs) {
    const state = run.conclusion || run.status || 'unknown';
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, n]) => n + ' ' + state).join(', ') || 'unknown';
}

export async function githubReport(repo, { hours = 24, token, fetchImpl = fetch, now = new Date() } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo)
    || /\/\.{1,2}$/.test(repo)) throw new Error(USAGE);
  const end = new Date(now);
  const start = new Date(end.getTime() - hours * 3600000);
  if (!Number.isSafeInteger(hours) || hours < 1 || !Number.isFinite(start.getTime())) {
    throw new Error(USAGE);
  }
  const within = date => Date.parse(date) >= start.getTime() && Date.parse(date) <= end.getTime();
  const gaps = new Set();
  const list = githubClient(repo, token, fetchImpl, gaps);
  const raw = await list('pulls', 'PR list', {
    required: true,
    query: { state: 'all', sort: 'updated', direction: 'desc' },
    until: rows => rows.some(row => Date.parse(row.updated_at) < start.getTime()),
  });
  const pulls = new Map();
  for (const pr of raw) {
    if (!Number.isSafeInteger(pr?.number) || !Number.isFinite(Date.parse(pr.updated_at))) {
      gaps.add('Skipped malformed PR metadata');
    } else if (within(pr.updated_at)) pulls.set(pr.number, pr);
  }
  if (pulls.size > MAX_PULLS) gaps.add('Limited to the ' + MAX_PULLS + ' most recently updated PRs');

  const people = new Map();
  function add(user, lines) {
    const name = user?.login || 'unknown author';
    if (!people.has(name)) people.set(name, []);
    people.get(name).push(...lines);
  }
  for (const pr of [...pulls.values()].slice(0, MAX_PULLS)) {
    const id = pr.number;
    const path = 'pulls/' + id;
    const url = 'https://github.com/' + repo + '/pull/' + id;
    const sha = pr.head?.sha;
    const reviews = await list(path + '/reviews', '#' + id + ' reviews');
    const files = await list(path + '/files', '#' + id + ' files');
    let checks = [];
    if (/^[a-f0-9]{7,64}$/i.test(sha ?? '')) {
      checks = await list('commits/' + sha + '/check-runs', '#' + id + ' checks', { key: 'check_runs' });
    } else gaps.add('#' + id + ' head SHA unavailable');
    const state = pr.merged_at ? 'merged' : pr.draft ? 'draft' : pr.state || 'unknown';
    add(pr.user, [
      '- PR author · [#' + id + '](' + url + ') · ' + state + ' · ' + snippet(pr.title, token),
      '  - Description ' + snippet(pr.body, token, 240),
      '  - [Head checks](' + url + '/checks) ' + snippet(checkSummary(checks), token),
      '  - [Files](' + url + '/files) ' + files.length + ' retrieved',
      ...changes(files, token),
    ]);
    const seen = new Set();
    for (const review of reviews) {
      if (!within(review.submitted_at) || seen.has(review.id)) continue;
      if (review.id != null) seen.add(review.id);
      const anchor = Number.isSafeInteger(review.id) ? '#pullrequestreview-' + review.id : '';
      add(review.user, ['- Reviewed [#' + id + '](' + url + anchor + ') · ' + snippet(review.state, token)]);
    }
  }

  const output = [
    '# GitHub activity · ' + repo, '', start.toISOString() + ' → ' + end.toISOString(), '',
    'PRs updated in this window, grouped by author and reviewer. An update does not prove the author worked today.',
    'Descriptions, files and head checks are current snapshots. Up to three files by change volume and two diff lines per file.',
    'Standalone commits, issues and legacy CI statuses are excluded. Production deployment: unknown.', '',
  ];
  if (!people.size) output.push('No visible PR updates in this window.', '');
  for (const [name, lines] of people) output.push('## ' + snippet(name, token), '', ...lines, '');
  if (gaps.size) output.push('## Coverage gaps', '', ...[...gaps].map(gap => '- ' + gap), '');
  const report = output.join('\n');
  return token ? report.replaceAll(token, '[redacted]') : report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , repo, flag, value, ...extra] = process.argv;
  try {
    if (extra.length || (flag !== undefined && (flag !== '--hours' || !/^\d+$/.test(value ?? '')))) {
      throw new Error(USAGE);
    }
    process.stdout.write(await githubReport(repo, {
      token: process.env.GITHUB_TOKEN, hours: value === undefined ? 24 : Number(value),
    }));
  } catch (error) {
    const safe = error.message === USAGE || /^PR list unavailable on page 1 \((HTTP \d+|network or response error)\)( GitHub rate limit reached\. Retry after reset\.)?$/.test(error.message);
    console.error(safe ? error.message : 'GitHub report failed.');
    process.exitCode = 1;
  }
}
