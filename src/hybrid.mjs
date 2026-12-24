import { collectActivity } from './activity.mjs';
import { collectSSH } from './ssh-activity.mjs';

// The SSH snapshot defines the branch scope. Spend a small part of the one
// 30-request REST scan on commit attribution; leave room for reviews and CI.
const MAX_API_BRANCHES = 5;
const names = label => label.split(', '); // Git refs cannot contain spaces.
const sshNotice = note => note.startsWith('SSH 仅同步提交');

function attributionRefs(snapshot, token) {
  // A cleaned display label may not be a usable branch name. Never send
  // redacted or clipped names, or the "no active branches" label, to GitHub.
  const eligible = names(snapshot.branch).filter(name =>
    name && !/\s|\[redacted\]|…$/u.test(name) && !name.includes(token));
  const selected = [];
  let uncovered = snapshot.commits.map(c => names(c.branch));
  // Prefer refs covering the most as-yet unattributed commits. SSH supplies
  // every branch membership even if REST only looks up one shared history.
  while (uncovered.length && selected.length < MAX_API_BRANCHES) {
    const counts = new Map();
    for (const refs of uncovered) {
      for (const ref of refs) counts.set(ref, (counts.get(ref) ?? 0) + 1);
    }
    const best = eligible.reduce((prev, ref) =>
      (counts.get(ref) ?? 0) > (counts.get(prev) ?? 0) ? ref : prev, null);
    if (!best) break;
    selected.push(best);
    uncovered = uncovered.filter(refs => !refs.includes(best));
  }
  return selected;
}

function combine(snapshot, api, refs) {
  const commits = new Map();
  function add(row, fromApi) {
    const sha = row.sha.toLowerCase();
    const branches = names(row.branch).filter(b => !fromApi || refs.includes(b));
    if (!branches.length) return;
    const old = commits.get(sha);
    const merged = old ? [...new Set([...names(old.branch), ...branches])] : branches;
    const commit = { ...(old ?? row), sha, branch: merged.join(', ') };
    // Only an exact SHA match can upgrade a Git signature to a GitHub login.
    // A display name alone is not evidence about any other commit.
    if (fromApi && row.author && row.author !== 'unknown') {
      commit.author = row.author;
      delete commit.authorSource;
    }
    commits.set(sha, commit);
  }
  for (const row of snapshot.commits) add(row, false);
  for (const row of api.commits) add(row, true);

  const prUnavailable = !api.pulls.length && !api.reviews.length &&
    api.gaps.some(note => /^PR list (?:unavailable|returned an invalid)|rate limit|scan aborted/i.test(note));
  const signatures = [...commits.values()].some(c => c.authorSource === 'git');
  const gaps = new Set(snapshot.gaps.filter(note => !sshNotice(note) || (prUnavailable && signatures)));
  for (const note of api.gaps) gaps.add(note);
  if (!prUnavailable && signatures) {
    gaps.add('部分提交保留 Git 署名，未核实 GitHub 账号。');
  }
  return {
    ...snapshot, commits: [...commits.values()].sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt)),
    pulls: api.pulls, reviews: api.reviews, gaps: [...gaps],
  };
}

export async function collectHybrid(repo, {
  since, until, token, directory, signal,
  sshImpl = collectSSH, activityImpl = collectActivity, fetchImpl = fetch,
} = {}) {
  // Both collectors take the same half-open interval. Do not reconstruct a
  // calendar day in the host's timezone or forward the API token to Git.
  const source = await sshImpl(repo, { directory, since, until });
  const snapshot = { ...source, commits: source.commits.map(c => ({ ...c, authorSource: 'git' })) };
  if (!token?.trim()) return snapshot;
  const branch = attributionRefs(snapshot, token);
  try {
    const api = await activityImpl(repo, {
      since, until, branch, includeCommits: branch.length > 0, token, signal, fetchImpl,
    });
    return combine(snapshot, api, branch);
  } catch {
    // Never include exception details, response bodies or request headers.
    return { ...snapshot, gaps: [...snapshot.gaps, 'GitHub API unavailable.'] };
  }
}
