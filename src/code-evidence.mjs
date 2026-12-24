// Keep the raw object local. Any model projection requires explicit opt-in.
// Pattern filters cannot identify every proprietary value.
const MAX_COMMITS = 5;
const MAX_FILES = 100;
const MAX_CODE_FILES = 10;
const MAX_REPORT_BYTES = 100_000;
const MAX_LINES = 70;
const MAX_PATCH_BYTES = 4096;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const SHA = /^[a-f0-9]{40}$/i;
const statuses = new Set(['added', 'removed', 'modified', 'renamed', 'copied', 'changed']);
const isCount = n => Number.isSafeInteger(n) && n >= 0;

// Credentials even in deleted lines or unchanged context suppress the file.
function credential(value, token) {
  return (token && value.includes(token)) ||
    /-----BEGIN|PRIVATE KEY|github_pat_|gh[pousr]_|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\b(?:sk|xox[a-z])-[\w-]{8,}|\beyJ[\w-]+\.|\bbearer\s|(?:password|passwd|secret|api[_-]?key|token|auth(?:orization)?|cookie|private[_-]?key|access[_-]?key|credential)["']?\s*[:=]|:\/\/[^\s/]+@|[?&](?:key|sig|signature|x-amz-signature)=/i.test(value);
}

function sensitive(value, token, path = false) {
  return credential(value, token) || /@|:\/\//.test(value) || (!path && /[\w+/=-]{40,}/.test(value));
}

function safePath(path, token) {
  return typeof path === 'string' && path.length > 0 && path.length <= 255 && !path.startsWith('/') && !path.includes('//') &&
    !/[\p{Cc}\p{Cf}\\]/u.test(path) && !sensitive(path, token, true) &&
    !/(?:^|\/)(?:$|\.{1,2}(?:\/|$)|\.env(?:\.|$)|\.git(?:\/|$)|\.npmrc|\.netrc|\.ssh|id_rsa|id_ed25519)/i.test(path) &&
    !/(?:secrets?|credentials?|password|passwd|private[_-]?key|api[_-]?key|(?:^|\/)tokens?[.-]|\.(?:pem|key|pfx|p12|jks)$)/i.test(path);
}

function category(path) {
  if (/(?:^|\/)(?:node_modules|vendor|dist|coverage|build|generated|out|configs?|settings)\//i.test(path) ||
      /(?:auth|config\.|settings\.|\.min\.|\.bundle\.|\.generated\.|\.gen\.|\.pb\.|[-_.]lock\.)/i.test(path)) return;
  if (/(?:^|\/)readme\.md$/i.test(path) ||
      /(?:^|\/)docs\/(?:.*\/)?(?:[^/]*[-_. ])?(?:releases?|changelogs?|updates?|news|发布|更新|变更|v?\d+\.)[^/]*\.mdx?$/i.test(path) ||
      /(?:^|\/)docs\/(?:releases?|changelogs?|release[-_ ]?notes?|发布说明)\/.*\.mdx?$/i.test(path)) return 'docs';
  if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|rb|scala|vue|svelte|css|scss|html|sql|sh|lua|exs?|dart)$/i.test(path)) return;
  if (/(?:^|[./_-])(?:tests?|specs?|e2e)(?:[./_-]|$)/i.test(path)) return 'tests';
  if (/(?:^|\/)(?:frontend|web|client|ui|components|pages)\/|\.(?:[jt]sx|vue|svelte|css|scss|html)$/i.test(path)) return 'frontend';
  if (/(?:^|\/)(?:backend|server|api|controllers|services|db)\/|\.sql$/i.test(path)) return 'backend';
  return 'other';
}

// Keep the whole-file block for opaque strings. A long, clearly declared
// identifier or a path of short URL segments can be dropped line by line.
function opaque(value) {
  for (const match of value.matchAll(/[\w+/=-]{40,}/g)) {
    const prefix = value.slice(Math.max(0, match.index - 256), match.index);
    if (/^[a-z_]{40,255}$/i.test(match[0]) && /(?:[a-z]{3,}[A-Z_]){2}/.test(match[0]) &&
        /\b(?:class|def|func|fn|function|const|type|interface|let|var)\s+$/.test(prefix)) continue;
    if ((/https?:\/\/[^\s]*$/i.test(prefix) || (/https?:$/i.test(prefix) && match[0].startsWith('//'))) &&
        /^[a-z\d_/-]+$/.test(match[0]) && !/[\w-]{32,}/.test(match[0])) continue;
    return true;
  }
  return false;
}

// Sample both ends of large edits in source order. A single oversized line
// must not exhaust the budget or hide a later, small change.
function sample(lines, limit, cost) {
  const first = [], last = [];
  let lo = 0, hi = lines.length - 1;
  while (lo <= hi && first.length + last.length < MAX_LINES && limit > 0) {
    const start = first.length <= last.length;
    const line = start ? lines[lo++] : lines[hi--];
    const bytes = cost(line, first.length + last.length > 0);
    if (bytes > limit) continue;
    limit -= bytes;
    (start ? first : last).push(line);
  }
  return first.concat(last.reverse()).join('\n');
}

function excerpt(patch, changed, token, gaps) {
  if (typeof patch !== 'string' || !patch ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}]|auto-generated|do not edit|code generated|binary files|git binary patch/iu.test(patch) ||
      credential(patch, token) || opaque(patch)) return '';
  const lines = [];
  for (const line of patch.split(/\r?\n/)) {
    if (!/^[+-]/.test(line) || /^([+]{3}|-{3}) /.test(line)) continue;
    if (line.length > MAX_PATCH_BYTES ||
        /@|:\/\/|\/\/[a-z\d.-]+\.[a-z]{2,}|\b(?:mailto:|www\.)|\b[a-z\d-]{1,63}\.(?:[a-z]{2,24}\/|(?:com|org|net|dev|io|app|cn|invalid|example)\b)|\]\(|[\w+/=-]{40,}/i.test(line)) {
      gaps.add('Some changed lines filtered for privacy or size.');
      continue;
    }
    lines.push(line);
  }
  const result = sample(lines, MAX_PATCH_BYTES, (line, separator) => Buffer.byteLength(line) + Number(separator));
  if (lines.length < changed || result.length < lines.join('\n').length) gaps.add('Changed lines truncated or incomplete.');
  return result;
}

function fileList(rows, token, gaps) {
  const files = [];
  if (rows.length > MAX_FILES) gaps.add('File list truncated at ' + MAX_FILES + ' per commit.');
  const groups = new Map();
  for (const row of rows.slice(0, MAX_FILES)) {
    const { filename: path, previous_filename: prior, additions, deletions, status } = row ?? {};
    if (!safePath(path, token) || (prior != null && !safePath(prior, token))
        || !statuses.has(status) || !isCount(additions) || !isCount(deletions)) {
      gaps.add('Sensitive or malformed file metadata omitted.');
      continue;
    }
    const item = { path, status, additions, deletions, patch: '' };
    files.push(item);
    const kind = category(path);
    if (kind && (prior == null || category(prior))) {
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push({ item, patch: row.patch });
    } else gaps.add('Only metadata for unsafe, generated, unsupported or missing patches.');
  }
  // Preserve GitHub's file order, but allocate excerpts across kinds of work.
  let count = 0;
  while (groups.size) {
    for (const [kind, group] of groups) {
      if (count === MAX_CODE_FILES) {
        gaps.add('Code excerpts truncated at ' + MAX_CODE_FILES + ' files per commit.');
        return files;
      }
      const { item, patch } = group.shift();
      if (!group.length) groups.delete(kind);
      item.patch = excerpt(patch, item.additions + item.deletions, token, gaps);
      if (item.patch) count++;
      else gaps.add('Only metadata for unsafe, generated, unsupported or missing patches.');
    }
  }
  return files;
}

// Budget serialized bytes, including JSON escaping. Keep paths before patches.
function fit(repo, changes, gaps) {
  const result = { repo, changes, gaps: [...gaps] };
  let size = Buffer.byteLength(JSON.stringify(result));
  if (size <= MAX_REPORT_BYTES) return result;
  result.gaps.push('Repository evidence truncated at 100000 bytes.');
  size = Buffer.byteLength(JSON.stringify(result));
  // Share remaining bytes among all selected files. Satisfy small excerpts
  // first so a late test or release note survives a large earlier change.
  const bytes = value => Buffer.byteLength(JSON.stringify(value)) - 2;
  const selected = changes.flatMap(change => change.files).filter(file => file.patch)
    .map(file => ({ file, length: bytes(file.patch) })).sort((a, b) => a.length - b.length);
  for (const entry of selected) size -= entry.length;
  for (const [i, { file, length }] of selected.entries()) {
    const limit = Math.floor((MAX_REPORT_BYTES - size) / (selected.length - i));
    if (length > limit) {
      file.patch = sample(file.patch.split('\n'), limit, (line, separator) => bytes(line) + (separator ? 2 : 0));
    }
    size += bytes(file.patch);
  }
  while (size > MAX_REPORT_BYTES && changes.length) {
    const files = changes.at(-1).files;
    if (files.length) size -= Buffer.byteLength(JSON.stringify(files.pop())) + (files.length ? 1 : 0);
    else size -= Buffer.byteLength(JSON.stringify(changes.pop())) + (changes.length ? 1 : 0);
  }
  return result;
}

async function boundedJSON(response) {
  if (Number(response.headers?.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return null;
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function description(data, input, token, gaps) {
  const author = [data.author?.login, input.author].find(name =>
    typeof name === 'string' && /^[a-z\d_-]{1,39}(?:\[bot\])?$/i.test(name) && !sensitive(name, token)) || 'unknown';
  const message = data.commit?.message ?? input.title;
  const text = typeof message === 'string' ? message.split(/[\r\n]/, 1)[0].trim() : '';
  if (sensitive(text, token) || /[\p{Cc}\p{Cf}]/u.test(text)) {
    gaps.add('Sensitive commit title omitted.');
    return { author, title: '[redacted]' };
  }
  if (text.length > 160) gaps.add('Commit title truncated.');
  return { author, title: text.slice(0, 160).toWellFormed() };
}

export async function collectPatches(repo, commits, { token, fetchImpl = fetch, signal } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo)
      || /\/\.{1,2}$/.test(repo) || !Array.isArray(commits)) {
    throw new Error('Expected GitHub OWNER/REPO and an array of commits.');
  }
  if (token != null && (typeof token !== 'string' || /[^!-~]/.test(token) || (token && repo.includes(token)))) {
    throw new Error('Invalid GitHub credential.');
  }
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenTeamLoop' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const seen = new Set(), gaps = new Set(), changes = [];
  for (const item of commits) {
    if (signal?.aborted) { gaps.add('Code evidence scan aborted.'); break; }
    if (typeof item?.sha !== 'string' || !SHA.test(item.sha) || (token && item.sha.includes(token))) {
      gaps.add('Skipped invalid commit ID.');
      continue;
    }
    const sha = item.sha.toLowerCase();
    if (seen.has(sha)) continue;
    if (seen.size === MAX_COMMITS) { gaps.add('Commit list truncated at ' + MAX_COMMITS + '.'); break; }
    seen.add(sha);
    const url = 'https://github.com/' + repo + '/commit/' + sha;
    const timeout = AbortSignal.timeout(12000);
    let stop = false;
    try {
      const response = await fetchImpl('https://api.github.com/repos/' + repo + '/commits/' + sha, {
        method: 'GET', headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      stop = response.headers?.get('x-ratelimit-remaining') === '0';
      if (stop || response.status === 429) gaps.add('GitHub rate limit reached.');
      if (!response.ok || response.redirected) {
        const status = Number.isInteger(response.status) ? response.status : 0;
        gaps.add('Commit evidence unavailable (HTTP ' + status + ').');
        if (status === 401) gaps.add('GitHub token rejected. Check credentials.');
        if (stop || [401, 403, 429].includes(status) || status >= 500 || response.redirected) break;
        continue;
      }
      const data = await boundedJSON(response);
      if (!data) gaps.add('Commit response missing or over 4 MiB. Skipped.');
      else if (data.sha !== sha || !Array.isArray(data.files)) gaps.add('Invalid commit response. Skipped.');
      else {
        if (/rel="next"/i.test(response.headers?.get('link') || '')) gaps.add('Commit file pages truncated.');
        const files = fileList(data.files, token, gaps);
        changes.push({ sha, ...description(data, item, token, gaps), url, files });
        if (!files.length) gaps.add('Commit without usable file metadata.');
      }
    } catch {
      // Never surface the upstream body, thrown error, credentials or URLs.
      gaps.add(signal?.aborted ? 'Code evidence scan aborted.' : 'Commit evidence unavailable (network or response error).');
      break;
    }
    if (stop) break;
  }
  return fit(repo, changes, gaps);
}
