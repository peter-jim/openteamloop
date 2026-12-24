// The channel receives a projection of the activity records, never source URLs,
// descriptions, diffs, filenames, raw check names, or upstream error messages.
const MAX_BYTES = 3500;
export { collect, title };
const credential = /github_pat_|gh[pousr]_|\bsk-[\w-]{10,}|\b(?:bearer|token|secret|password|authorization|api[_-]?key|javascript|mailto)\b|private key|\[redacted\]/i;
const login = value => typeof value === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,79}(?:\[bot\])?$/u.test(value)
  && !credential.test(value) ? value : 'unknown';
const positive = n => Number.isSafeInteger(n) && n > 0;
const list = value => Array.isArray(value) ? value : [];
const reviews = new Map([
  ['APPROVED', '通过'], ['COMMENTED', '评论'], ['CHANGES_REQUESTED', '要求修改'], ['DISMISSED', '已撤销'],
]);

function clip(text, length) {
  const points = Array.from(text);
  return points.length > length ? points.slice(0, length - 1).join('') + '…' : text;
}

function title(value) {
  if (typeof value !== 'string') return '';
  const text = value.toWellFormed().normalize('NFKC').trim();
  // Omit a suspicious subject as a unit. Stripping fragments can expose the
  // rest of a URL, a credential, or the second half of a markup instruction.
  if (!text || /[\p{Cc}\p{Cf}<>`@{}=\\/]|[\u2028\u2029]|^[+-]|\S[.。]\S/iu.test(text) ||
      credential.test(text)) return '';
  return ' · ' + clip(text.replace(/\s+/g, ' '), 46);
}

function branchName(value) {
  if (!value || value === 'default') return '默认分支';
  if (value === '近 14 天无活跃分支') return value;
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_.\/-]+$/u.test(value) ||
      credential.test(value)) return '分支名省略';
  return clip(value.replaceAll('.', '·'), 32);
}

function branchList(value) {
  return typeof value === 'string' ? value.split(/,\s*/).map(branchName) : ['默认分支'];
}

function gapReason(raw) {
  const note = typeof raw === 'string' ? raw : '';
  if (note.startsWith('部分提交保留 Git 署名')) return '部分提交为 Git 署名';
  if (/SSH/i.test(note)) return 'GitHub SSH · 作者为 Git 署名，PR、评审、CI 不可见';
  if (note.includes('活跃分支超过')) return '仅扫描最近的活跃分支';
  if (note.includes('层历史边界')) return '达到历史深度上限，可能遗漏提交';
  if (note.startsWith('仅本机快照')) return '仅本机快照，作者为 Git 署名，PR、评审、CI 不可见' +
    (note.includes('未推送') ? '，可能含未推送提交' : '');
  if (note.includes('浅克隆')) return '浅克隆可能遗漏历史提交';
  if (/rate limit/i.test(note)) return 'GitHub 限流';
  if (/request limit/i.test(note)) return '请求数达上限';
  if (/aborted/i.test(note)) return '采集中止';
  const item = /checks|head SHA/i.test(note) ? 'CI' : /review/i.test(note) ? '评审'
    : /commit/i.test(note) ? '提交' : /files/i.test(note) ? '文件'
    : /merger/i.test(note) ? '合并人' : /PR list|PR metadata/i.test(note) ? 'PR' : '数据';
  const status = note.match(/\bHTTP [45]\d\d\b/)?.[0];
  return item + (/truncated|limited to/i.test(note) ? '有截断' : '缺失') + (status ? ' ' + status : '');
}

function ci(value) {
  const codes = typeof value === 'string' ? value.split(/,\s*/) : [];
  const has = pattern => codes.some(s => /^[1-9]\d* /.test(s) && pattern.test(s.split(' ')[1]));
  if (has(/^(failure|timed_out|startup_failure|action_required)$/)) return 'CI 有失败或需处理';
  if (has(/^(pending|in_progress|queued)$/)) return 'CI 进行中';
  if (has(/^(cancelled|stale)$/)) return 'CI 未完成';
  if (codes.length && codes.every(s => /^[1-9]\d* (success|neutral|skipped)$/.test(s))
      && has(/^success$/)) return 'CI 通过';
  return 'CI 未知';
}

// Branch selection affects only commits. Repeated PR snapshots may differ if
// one scan ran out of its request budget before retrieving checks or authors.
function collect(reports) {
  const repos = new Map(), commits = new Map(), pulls = new Map(), assessments = new Map();
  const gaps = new Set();
  for (const report of reports) {
    const repo = report?.repo;
    if (typeof repo !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo)
        || /\/\.{1,2}$/.test(repo)) {
      gaps.add('仓库信息无效');
      continue;
    }
    const key = repo.toLowerCase();
    if (!repos.has(key)) repos.set(key, { repo, index: repos.size + 1, branches: new Set() });
    const scope = repos.get(key);
    for (const branch of branchList(report.branch)) scope.branches.add(branch);
    for (const raw of list(report.gaps)) gaps.add(gapReason(raw));
    if (report.failed) gaps.add('第 ' + scope.index + ' 仓采集不完整');
    for (const c of list(report.commits)) {
      if (typeof c?.sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(c.sha)) {
        gaps.add('提交标识无效');
        continue;
      }
      const sha = c.sha.toLowerCase(), id = key + ':' + sha;
      if (!commits.has(id)) commits.set(id, { scope, sha, author: login(c.author), title: c.title, branches: new Set() });
      for (const branch of branchList(c.branch || report.branch)) {
        commits.get(id).branches.add(branch);
        scope.branches.add(branch);
      }
    }
    for (const pr of list(report.pulls)) {
      if (!positive(pr?.number)) { gaps.add('PR 编号无效'); continue; }
      const id = key + ':' + pr.number;
      const row = pulls.get(id) ?? { id, scope, number: pr.number, title: pr.title, checks: 'CI 未知' };
      if (!row.author || row.author === 'unknown') row.author = login(pr.author);
      if (!row.mergedBy || row.mergedBy === 'unknown') row.mergedBy = login(pr.mergedBy);
      row.opened ||= pr.opened === true;
      row.merged ||= pr.merged === true;
      if (['open', 'draft', 'closed', 'merged'].includes(pr.state)) row.state = pr.state;
      const checks = ci(pr.checks);
      if (checks !== 'CI 未知' && row.checks !== 'CI 有失败或需处理') row.checks = checks;
      pulls.set(id, row);
    }
    for (const review of list(report.reviews)) {
      if (!positive(review?.number) || !reviews.has(review.state)) continue;
      const id = key + ':' + review.number;
      const author = login(review.author);
      const anchor = typeof review.url === 'string' && review.url.match(/#pullrequestreview-(\d+)$/)?.[1];
      const identity = anchor || author.toLowerCase() + ':' + review.state;
      assessments.set(id + ':' + identity, { id, scope, number: review.number, author, state: review.state, title: review.title });
    }
  }
  return { repos, commits, pulls, assessments, gaps };
}

export function digest(reports, { label, author, compact = false } = {}) {
  const { repos, commits, pulls, assessments, gaps } = collect(reports);
  const period = typeof label === 'string' && /^[\p{L}\p{N} ·:-]{1,48}$/u.test(label) ? label : '本期';
  const filter = author ? login(author).toLowerCase() : null;
  const matches = name => !filter || (filter !== 'unknown' && name.toLowerCase() === filter);
  const prefix = scope => repos.size > 1 ? '〔' + scope.index + '〕' : '';
  const ref = row => prefix(row.scope) + '#' + row.number;
  const subject = row => compact ? '' : title(row.title);
  const people = new Map(), related = new Set(), states = [];
  const counts = { commits: 0, opened: 0, merged: 0, reviewed: 0 };
  function action(name, type, priority, text) {
    if (!matches(name)) return;
    counts[type]++;
    const key = name.toLowerCase();
    if (!people.has(key)) people.set(key, { name: key === 'unknown' ? '账号未知' : name, actions: [] });
    people.get(key).actions.push({ priority, text });
  }
  for (const r of assessments.values()) {
    if (matches(r.author)) related.add(r.id);
    action(r.author, 'reviewed', r.state === 'CHANGES_REQUESTED' ? 0 : 3,
      '评审 ' + ref(r) + ' · ' + reviews.get(r.state) + subject(r));
  }
  for (const c of commits.values()) {
    const branches = clip([...c.branches].join('、'), 50);
    action(c.author, 'commits', 4, '提交 ' + prefix(c.scope) + c.sha.slice(0, 8) + ' · ' + branches + subject(c));
  }
  for (const p of pulls.values()) {
    if (p.opened) action(p.author, 'opened', 2, '新开 ' + ref(p) + subject(p));
    if (p.merged) action(p.mergedBy, 'merged', 1, '合并 ' + ref(p) + subject(p));
    if (!matches(p.author) && !(p.merged && matches(p.mergedBy)) && !related.has(p.id)) continue;
    const state = p.merged || p.state === 'merged' ? '已合并' : p.state === 'open' ? '未合入'
      : p.state === 'draft' ? '草稿' : p.state === 'closed' ? '已关闭' : '状态未知';
    const priority = p.checks === 'CI 有失败或需处理' ? 0 : state === '未合入' ? 1
      : state === '已合并' || state === '已关闭' ? 3 : 2;
    states.push({ priority, text: ref(p) + ' · ' + state + ' · ' + p.checks + subject(p) });
  }

  const localOnly = reports.length > 0 && reports.every(report =>
    list(report?.gaps).some(gap => typeof gap === 'string' && gap.startsWith('仅本机快照')));
  const commitsOnly = localOnly || [...gaps].some(g => g.startsWith('GitHub SSH') || g.startsWith('仅本机快照'));
  const header = [(localOnly ? '本机 Git 进展' : 'GitHub 进展') + ' · ' + period + (filter ? ' · ' + login(author) : ''),
    `提交 ${counts.commits}` + (commitsOnly ? '' : ` · 新开 PR ${counts.opened} · 合并 ${counts.merged} · 评审 ${counts.reviewed}`)];
  if (!people.size) header.push('本期暂无可核实的个人活动。');
  const coverage = ['覆盖 ' + repos.size + ' 个仓库 · 提交按分支' + (commitsOnly ? '' : '，PR 全仓去重') + ' · 上线未知'];
  if (!repos.size) gaps.add('无可用仓库');
  if (gaps.size) coverage.push('⚠ 覆盖不全 · ' + clip([...gaps].join('、'), 120));
  const order = (a, b) => a.priority - b.priority;
  const members = [...people.values()];
  for (const person of members) person.actions.sort(order);
  members.sort((a, b) => order(a.actions[0], b.actions[0]));
  // Allocate one line per person before a prolific author gets a second one.
  const activity = members.flatMap(({ name, actions }) =>
    actions.map(({ text }, index) => ({ index, text: name + ' · ' + text +
      (index === 0 && actions.length > 1 ? '（共 ' + actions.length + ' 项）' : '') })))
    .sort((a, b) => a.index - b.index);
  const sections = [
    { heading: 'PR 状态（更新不计入个人活动）', rows: states.sort(order).map(row => row.text) },
    { heading: '成员动态', rows: activity.map(row => row.text) },
    { heading: coverage.join('\n'), rows: [...repos.values()].map(scope =>
      prefix(scope) + clip([...scope.branches].join('、'), 64) + ' · https://github.com/' + scope.repo) },
  ];
  const note = '… 消息已截断，以上统计包含省略项。';
  // Reserve space for headings and an explicit notice, then fit whole lines.
  const active = sections.filter(s => s.rows.length || s === sections[2]);
  let room = MAX_BYTES - Buffer.byteLength([...header, ...active.map(s => '\n' + s.heading), note].join('\n'));
  for (const s of active) s.lines = [];
  for (let i = 0; active.some(s => s.rows.length > i); i++) {
    for (const s of active) {
      if (s.lines.length !== i || i >= s.rows.length) continue;
      const size = Buffer.byteLength(s.rows[i]) + 1;
      if (size > room) continue;
      s.lines.push(s.rows[i]);
      room -= size;
    }
    if (active.every(s => s.lines.length <= i || s.lines.length === s.rows.length)) break;
  }
  const output = [...header];
  for (const s of active) if (s.lines.length || s === sections[2]) output.push('\n' + s.heading, ...s.lines);
  if (active.some(s => s.lines.length < s.rows.length)) output.push(note);
  return output.join('\n');
}
