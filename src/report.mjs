import { createHash } from 'node:crypto';
import { collect, digest, title } from './digest.mjs';

const periods = new Map([['today', '今天'], ['yesterday', '昨天'], ['week', '近 7 天']]);
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const hash = text => createHash('sha256').update(text).digest('base64');

function options(items) {
  return Array.from(new Set(items)).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    .map(item => '<option>' + escape(item) + '</option>').join('');
}

function panel({ command, label, reports, text, timeZone = 'Asia/Shanghai' }, index) {
  // Verify the channel copy against our own projection. Arbitrary upstream
  // text (including error messages) never becomes a second data source.
  const full = digest(reports, { label });
  const compact = digest(reports, { label, compact: true });
  const hideTitles = text !== full;
  const preview = hideTitles ? compact : full;
  const { repos, commits, gaps } = collect(reports);
  const clock = new Intl.DateTimeFormat('zh-CN', {
    timeZone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  for (const report of reports) {
    if (!Array.isArray(report?.commits) || typeof report.repo !== 'string') continue;
    for (const item of report.commits) {
      if (typeof item?.sha !== 'string' || typeof item.committedAt !== 'string') continue;
      const row = commits.get(report.repo.toLowerCase() + ':' + item.sha.toLowerCase());
      const timestamp = Date.parse(item.committedAt);
      if (row && Number.isFinite(timestamp)) row.time = timestamp;
    }
  }
  const rows = [...commits.values()].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  const accounts = new Map();
  for (const c of rows) {
    const key = c.author.toLowerCase();
    if (!accounts.has(key)) accounts.set(key, key === 'unknown' ? '署名未知' : c.author);
  }
  const safeLabel = typeof label === 'string' && /^[\p{L}\p{N} ·:-]{1,48}$/u.test(label)
    ? label : periods.get(command);
  const content = rows.map(c => {
    const author = escape(accounts.get(c.author.toLowerCase()));
    const repo = escape(c.scope.repo);
    const subject = hideTitles ? '' : title(c.title).slice(3);
    const time = c.time == null ? '' : '<time>' + escape(clock.format(c.time)) + '</time>';
    return `<li data-author="${author}" data-repo="${repo}">
      <div class="who"><span class="avatar" aria-hidden="true">${[...author][0].toUpperCase()}</span>${author}</div>
      <div class="detail"><strong>${escape(subject || '提交标题已隐藏')}</strong>
        <div class="refs">${repo}${[...c.branches].map(b => '<span>' + escape(b) + '</span>').join('')}</div>
      </div>
      <div class="proof"><a href="https://github.com/${repo}/commit/${c.sha}" target="_blank" rel="noopener noreferrer" aria-label="在 GitHub 打开提交 ${c.sha}">${c.sha.slice(0, 8)} ↗</a>${time}</div>
    </li>`;
  }).join('');
  const caveats = [...gaps].map(escape).join(' · ');
  return `<section id="window-${command}"${index ? ' hidden' : ''}>
    <div class="top"><div><p class="eyebrow">${escape(safeLabel)}</p>
      <h1>${command === 'week' ? '团队周报' : '团队日报'}</h1></div>
      <div class="stats"><div><b>${rows.length}</b>提交</div><div><b>${accounts.size}</b>署名</div><div><b>${repos.size}</b>仓库</div></div>
    </div>
    <p class="scope">${escape(clock.resolvedOptions().timeZone)} · ${caveats ? caveats + ' · ' : ''}同仓库跨分支已去重 · 上线状态未知
      <a class="jump" href="#preview-${command}">查看群消息 ↓</a></p>
    <div class="columns">
      <article>
        <div class="bar"><h2>提交记录</h2><output aria-live="polite">${rows.length} 条</output></div>
        <div class="filters">
          <select aria-label="按提交者筛选"><option value="">全部署名</option>${options(accounts.values())}</select>
          <select aria-label="按仓库筛选"><option value="">全部仓库</option>${options([...repos.values()].map(s => s.repo))}</select>
          <button type="button" class="clear">重置</button>
        </div>
        <ul>${content}</ul>
        <p class="empty"${rows.length ? ' hidden' : ''}>${rows.length ? '当前筛选下没有提交。' : '本期没有可见的提交记录。'}</p>
      </article>
      <aside id="preview-${command}"><div class="bar"><h2>群消息预览</h2><span>Lark</span></div>
        <p>完整时段原文，不随筛选变化</p>
        <pre>${escape(preview)}</pre>
        <a class="jump" href="#report-top">返回时段选择 ↑</a>
      </aside>
    </div>
  </section>`;
}

const script = `
const tabs = document.querySelectorAll('nav button');
const panels = document.querySelectorAll('section');
tabs.forEach((tab, i) => tab.addEventListener('click', () => {
  tabs.forEach((b, j) => b.setAttribute('aria-pressed', String(i === j)));
  panels.forEach((panel, j) => { panel.hidden = i !== j; });
}));
for (const panel of panels) {
  const [author, repo] = panel.querySelectorAll('select');
  const rows = panel.querySelectorAll('li');
  function update() {
    let count = 0;
    for (const row of rows) {
      row.hidden = (author.value !== '' && author.value !== row.dataset.author)
        || (repo.value !== '' && repo.value !== row.dataset.repo);
      if (!row.hidden) count++;
    }
    panel.querySelector('output').textContent = count + ' 条';
    panel.querySelector('.empty').hidden = count !== 0;
  }
  panel.addEventListener('change', update);
  panel.querySelector('.clear').addEventListener('click', () => {
    author.value = repo.value = '';
    update();
  });
}
`;

const style = `
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:#f5f7fa;color:#182437;font:14px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
header{background:#fff;border-bottom:1px solid #e1e6ed}
main,.wrap{width:min(1220px,93%);margin:auto}
.wrap,.bar,.top,.stats,nav,.filters,.brand,.who,.refs{display:flex;align-items:center}
.wrap,.top,.bar{justify-content:space-between}
.wrap{min-height:68px}
.brand{font-size:17px;font-weight:750;letter-spacing:-.4px;gap:10px}
.mark{display:grid;place-items:center;color:white;background:#3157cf;width:30px;height:30px;border-radius:9px;font:700 23px system-ui}
nav{gap:3px;background:#edf0f6;padding:4px;border-radius:11px}
button,select{font:inherit;cursor:pointer;color:#465875;background:transparent;border:none}
button{padding:6px 20px;border-radius:8px;font-weight:600}
button[aria-pressed=true]{background:white;box-shadow:0 1px 4px #283b5c22;color:#204ac2}
button:hover,a:hover{color:#193fad;background:#e4edff}
button:focus-visible,select:focus-visible,a:focus-visible{outline:3px solid #809fff;outline-offset:2px}
.top{margin:32px 0 14px}
h1,h2,p,pre,ul{margin:0}
h1{font-size:30px;line-height:1.4;letter-spacing:-1px}
h2{font-size:17px}
.eyebrow{color:#3956ac;font-weight:600;margin-bottom:4px}
.stats{gap:26px;color:#5a697e}
.stats div+div{border-left:1px solid #dce2ee;padding-left:26px}
b{display:block;color:#182437;font-size:26px;line-height:1.35;font-variant-numeric:tabular-nums}
.scope,aside p,footer,.empty{color:#5c6c81;font-size:13px}
.scope{margin-bottom:22px;overflow-wrap:anywhere}
.columns{display:grid;grid-template-columns:minmax(0,1.8fr) minmax(320px,1fr);gap:20px;align-items:start}
aside,article{background:white;border-radius:16px;border:1px solid #e1e6ef;box-shadow:0 2px 6px #19345704;min-width:0}
article{padding:18px 22px 6px}
aside{padding:18px;position:sticky;top:12px}
aside p{margin:5px 0 14px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f6fc;border-radius:10px;padding:15px;font:13px/1.75 system-ui;max-height:calc(100vh - 160px);overflow:auto}
.bar span,output{color:#365bbb;background:#eef3fe;border-radius:6px;padding:2px 9px;font-size:12px;font-weight:600}
.filters{gap:8px;margin:16px 0}
select{min-width:0;flex:1;padding:8px;border:1px solid #d8dfeb;border-radius:8px}
.clear{padding:6px 8px;color:#3356bd}
ul{padding:0;list-style:none}
li{display:grid;grid-template-columns:minmax(100px,1fr) minmax(0,3fr) auto;gap:14px;align-items:start;padding:17px 0;border-top:1px solid #edf0f5;overflow-wrap:anywhere}
.who{font-weight:600;gap:9px;font-size:13px}
.avatar{flex:none;display:grid;place-items:center;width:26px;height:26px;border-radius:50%;background:#e0f4f1;color:#12645a}
.refs{margin-top:6px;gap:5px;flex-wrap:wrap;font-size:12px;color:#5a687b}
.refs span{color:#4f6380;background:#f1f4f9;border-radius:5px;padding:1px 6px;max-width:100%}
a{font:13px/1.7 ui-monospace,monospace;color:#244ec2;text-decoration:none}
.proof{text-align:right}time{display:block;font-size:12px;color:#60738a;margin-top:6px;font-variant-numeric:tabular-nums}
.empty{text-align:center;padding:40px 0 55px}
footer{padding:25px 0 36px}
.jump{display:none}
@media(max-width:900px){.columns{grid-template-columns:100%}aside{position:static}pre{max-height:none}.jump{display:block;margin-top:9px;width:fit-content}}
@media(max-width:620px){
 main,.wrap{width:92%}.wrap{padding:13px 0;gap:12px;flex-wrap:wrap}.brand{font-size:15px;gap:6px}
 button{padding:6px 10px}button,select{font-size:13px}.mark{width:25px;height:25px;font-size:19px}
 .top{margin-top:20px;align-items:flex-start;flex-direction:column;gap:14px}h1{font-size:25px}
 .stats{gap:18px}.stats div+div{padding-left:18px}b{display:inline;margin-right:5px;font-size:21px}
 article,aside{padding:16px}li{grid-template-columns:minmax(0,1fr) auto;gap:8px;padding:15px 0}
 .detail{grid-column:1/-1;grid-row:2}.proof{align-self:center}.scope{margin-bottom:16px}
}
`;

export function reportPage(windows) {
  if (!Array.isArray(windows) || !windows.length || windows.some(w => !periods.has(w?.command) ||
    !Array.isArray(w.reports)) || new Set(windows.map(w => w.command)).size !== windows.length) {
    throw new TypeError('Expected distinct report periods and their activity records.');
  }
  const tabs = windows.map(({ command }, i) =>
    `<button type="button" aria-controls="window-${command}" aria-pressed="${!i}">${periods.get(command)}</button>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; base-uri 'none'; form-action 'none'; connect-src 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>团队进展 · OpenTeamLoop</title><style>${style}</style></head>
<body><header id="report-top"><div class="wrap"><div class="brand"><span class="mark" aria-hidden="true">∞</span>OpenTeamLoop</div>
<nav aria-label="报告时段">${tabs}</nav></div></header>
<main>${windows.map(panel).join('')}
<footer>离线快照 · 点击提交编号可在 GitHub 核对记录，访问需具备相应权限。</footer>
</main><script>${script}</script></body></html>`;
}
