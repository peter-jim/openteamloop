const MAX_PAGES = 3;
const OWNER_REPO = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const SHA = /^[a-f\d]{40}$/i;
const CONCLUSIONS = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out',
  'action_required', 'stale', 'startup_failure',
]);
const RUN_STATES = new Set(['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending']);
const STATUS_STATES = new Set(['success', 'failure', 'pending', 'error']);

function validateRepo(repo) {
  if (typeof repo !== 'string' || !OWNER_REPO.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected GitHub repository OWNER/REPO.');
  }
}

// One read-only client per scan. CI evidence consumes the same quota as the
// parent PR scan, so switching endpoints cannot bypass request or rate limits.
export function githubReader(repo, { token, fetchImpl = fetch, signal, limit, gaps = new Set() }) {
  validateRepo(repo);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenTeamLoop' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let remaining = limit;
  let stopped = false;

  async function get(path, label, query = {}) {
    if (stopped) return;
    if (signal?.aborted || !remaining) {
      stopped = true;
      gaps.add(signal?.aborted ? 'GitHub scan aborted.' : 'GitHub request limit reached (' + limit + ').');
      return;
    }
    if (!/^[a-z\d-]+(?:\/[a-z\d-]+)*$/i.test(path)) throw new Error('Invalid GitHub API path.');
    remaining--;
    const url = new URL('https://api.github.com/repos/' + repo + '/' + path);
    url.search = new URLSearchParams(query);
    let response;
    try {
      const timeout = AbortSignal.timeout(12000);
      response = await fetchImpl(url.href, {
        method: 'GET', redirect: 'error', headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const header = name => response.headers?.get?.(name);
      let limited = response.status === 429 || header('x-ratelimit-remaining') === '0';
      if (response.status === 403 && !limited) {
        limited = header('retry-after') != null ||
          /rate limit|abuse detection/i.test((await response.json().catch(() => null))?.message);
      }
      if (limited) {
        stopped = true;
        gaps.add('GitHub rate limit reached. Further requests skipped.');
      }
      if (!response.ok) throw new Error();
      return { data: await response.json(), next: /rel="next"/i.test(header('link') ?? '') };
    } catch {
      // Never forward API errors, network exceptions, or credentials.
      const reason = Number.isInteger(response?.status) && !response.ok ?
        'HTTP ' + response.status : 'network or response error';
      gaps.add(label + ' unavailable (' + reason + ').');
    }
  }

  async function list(path, label, query = {}, { key, done } = {}) {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await get(path, label, { ...query, per_page: 100, page });
      if (!result) break;
      const items = key ? result.data?.[key] : result.data;
      if (!Array.isArray(items)) {
        gaps.add(label + ' returned an invalid response.');
        break;
      }
      rows.push(...items);
      // Build URLs ourselves. Link is only a signal that more pages exist.
      if (done?.(items) || (!result.next && !(key && result.data.total_count > rows.length))) {
        return { rows, complete: true };
      }
      if (!items.length || page === MAX_PAGES) {
        gaps.add(label + ' truncated at ' + page + ' pages.');
        break;
      }
    }
    return { rows, complete: false };
  }
  return { get, list, gaps };
}

function clean(value, token) {
  if (typeof value !== 'string') return 'unknown';
  const text = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if ((token && (value.includes(token) || text.includes(token))) ||
      /@|:\/\/|github_pat_|gh[pousr]_|\bsk-[\w-]{10,}|-----BEGIN .*PRIVATE KEY|\b(?:password|secret|api[_-]?key|token|authorization)\b\s*["']?\s*[:=]|\bbearer\s+/i.test(text)) {
    return '[redacted]';
  }
  return text.length > 120 ? text.slice(0, 120).toWellFormed() + '…' : text || 'unknown';
}

function summarize(runs, statuses) {
  const counts = new Map();
  const add = state => counts.set(state, (counts.get(state) ?? 0) + 1);
  for (const run of runs) {
    add(run.conclusion ?? (['queued', 'in_progress'].includes(run.status) ? run.status : 'pending'));
  }
  for (const status of statuses) add(status.state === 'error' ? 'failure' : status.state);
  return [...counts].map(([state, count]) => count + ' ' + state).join(', ') || 'unknown';
}

// Fine-grained tokens may expose Actions and commit statuses but not Checks.
// The optional time filter is used only by activity reports, never by live PRs.
export async function collectCI(repo, sha, { token, fetchImpl = fetch, signal, reader, within, label = 'CI' } = {}) {
  validateRepo(repo);
  if (typeof sha !== 'string' || !SHA.test(sha)) throw new Error('Expected a full GitHub commit SHA.');
  const { list, gaps } = reader ?? githubReader(repo, { token, fetchImpl, signal, limit: 6 });
  const actions = await list('actions/runs', label + ' checks (Actions)', { head_sha: sha }, { key: 'workflow_runs' });
  const combined = await list('commits/' + sha + '/status', label + ' checks (statuses)', {}, { key: 'statuses' });
  let complete = actions.complete && combined.complete;
  const byId = new Map(), byContext = new Map();

  function invalid() {
    complete = false;
    gaps.add(label + ' checks contain incomplete or mismatched metadata.');
  }
  function inWindow(date) {
    if (!within) return true;
    if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))) invalid();
    return within(date);
  }
  for (const row of actions.rows) {
    if (!Number.isSafeInteger(row?.id) || row.id < 1 ||
        (row.head_sha != null && row.head_sha?.toLowerCase?.() !== sha.toLowerCase())) {
      invalid();
      continue;
    }
    const status = row.status ?? (row.conclusion ? 'completed' : null);
    const conclusion = row.conclusion ?? null;
    if (!RUN_STATES.has(status) ||
        (status === 'completed' ? !CONCLUSIONS.has(conclusion) : conclusion !== null)) {
      invalid();
      continue;
    }
    // Never credit a rerun completed after the requested day to an earlier start.
    const date = status === 'completed' ? row.completed_at ?? row.updated_at :
      row.run_started_at ?? row.created_at ?? row.updated_at;
    if (!inWindow(date)) continue;
    byId.set(row.id, {
      id: row.id, name: clean(row.name, token), status, conclusion,
      url: 'https://github.com/' + repo + '/actions/runs/' + row.id,
    });
  }
  // The combined endpoint lists the latest status per case-insensitive context.
  for (const row of combined.rows) {
    if (typeof row?.context !== 'string' || !row.context.trim() || !STATUS_STATES.has(row.state)) {
      invalid();
      continue;
    }
    if (!inWindow(row.updated_at ?? row.created_at)) continue;
    const key = row.context.toLowerCase();
    if (!byContext.has(key)) byContext.set(key, { context: clean(row.context, token), state: row.state });
  }
  const runs = [...byId.values()], statuses = [...byContext.values()];
  const checks = complete ? summarize(runs, statuses) : 'unknown';
  return { checks, runs, statuses, gaps: [...gaps] };
}
