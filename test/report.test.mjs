import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { digest } from '../src/digest.mjs';
import { reportPage } from '../src/report.mjs';

const repo = 'demo-shop/catalog';
const commit = {
  sha: 'a'.repeat(40), branch: 'main', author: 'Example Author',
  title: 'Polish search & filters', committedAt: '2026-06-01T19:05:00.000Z',
};
function period(command = 'today', commits = [commit], compact = false) {
  const reports = [{ repo, branch: 'main, dev', commits, pulls: [], reviews: [], gaps: ['SSH'] }];
  const label = '06-02';
  return { command, label, timeZone: 'Asia/Shanghai', reports, text: digest(reports, { label, compact }) };
}

test('renders all periods with distinct local times, branch membership and canonical evidence', () => {
  const first = period('today', [commit, { ...commit, branch: 'dev' },
    { ...commit, sha: 'b'.repeat(40), committedAt: '2026-06-01T20:15:00.000Z' }]);
  const html = reportPage([first, period('yesterday', []), period('week', [])]);
  assert.equal(html.match(/<li /g).length, 2);
  assert.ok(html.includes('https://github.com/demo-shop/catalog/commit/' + commit.sha));
  assert.ok(html.indexOf('04:15') < html.indexOf('03:05'));
  assert.match(html, /<span>main<\/span><span>dev<\/span>/);
  assert.ok(html.includes('<pre>' + first.text.replaceAll('&', '&amp;') + '</pre>'));
  assert.match(html, /id="window-yesterday" hidden/);
  assert.match(html, /id="window-week" hidden/);
  assert.match(html, /本期没有可见的提交/);
  assert.match(html, /GitHub SSH/);
});

test('rejects arbitrary window commands and never embeds untrusted source fields or message bodies', () => {
  const bad = '</pre><script>leak()</script>https://private.invalid/x?secret=1';
  const item = period('today', [{ ...commit, title: bad, url: bad, author: bad, branch: bad }]);
  item.reports[0].pulls.push({ number: 1, description: bad, files: ['hidden.js'], title: 'hidden@example.invalid' });
  item.reports[0].gaps.push(bad);
  item.reports.push({ repo: bad, commits: [{ ...commit, sha: bad }] });
  item.label = bad;
  item.text = bad;
  assert.doesNotMatch(reportPage([item]), /hidden\.js|leak\(|private\.invalid|secret=|@example/);
  assert.throws(() => reportPage([{ ...item, command: bad }]), /distinct report/);
  assert.throws(() => reportPage([period(), period()]), /distinct report/);
  assert.doesNotMatch(reportPage([period('today', [commit], true)]), /Polish search/);
});

test('retains every commit beyond the group text limit and hides sensitive subjects', () => {
  const items = Array.from({ length: 300 }, (_, i) => ({
    ...commit, sha: i.toString(16).padStart(40, '0'), title: i % 2 ? '常规修正' : 'ghp_never_print',
  }));
  const html = reportPage([period('today', items)]);
  assert.equal(html.match(/<li /g).length, 300);
  assert.match(html, /消息已截断/);
  assert.doesNotMatch(html, /ghp_never_print/);
  assert.match(html, /常规修正/);
});

test('CSP authorizes only static content, tabs and filters work without a network', () => {
  const html = reportPage([period(), period('week')]);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /unsafe-inline|\bsrc=|<link |\bonclick=|innerHTML|\bfetch\(/i);
  const script = html.match(/<script>([^]*?)<\/script>/)[1];
  const style = html.match(/<style>([^]*?)<\/style>/)[1];
  for (const content of [script, style]) {
    const hash = createHash('sha256').update(content).digest('base64');
    assert.ok(html.includes("'sha256-" + hash + "'"));
  }
  const button = () => ({
    setAttribute(k, v) { this[k] = v; },
    addEventListener(k, cb) { this[k] = cb; },
  });
  const tabs = [button(), button()];
  const panels = tabs.map(() => {
    const nodes = { select: [{ value: '' }, { value: '' }], output: {}, '.empty': {}, '.clear': button(),
      li: [{ dataset: { author: 'A', repo: 'A' } }, { dataset: { author: 'A', repo: 'B' } }] };
    return { ...button(), nodes, querySelector: k => nodes[k], querySelectorAll: k => nodes[k] };
  });
  runInNewContext(script, { document: { querySelectorAll: k => k === 'section' ? panels : tabs } });
  tabs[1].click();
  assert.deepEqual(panels.map(p => p.hidden), [true, false]);
  const current = panels[1], { select, output } = current.nodes;
  select[1].value = 'B';
  current.change();
  assert.equal(output.textContent, '1 条');
  select[0].value = 'Z';
  current.change();
  assert.equal(current.nodes['.empty'].hidden, false);
  current.nodes['.clear'].click();
  assert.equal(output.textContent, '2 条');
});
