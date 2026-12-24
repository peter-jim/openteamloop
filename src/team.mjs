import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectActivity } from './activity.mjs';
import { collectSSH } from './ssh-activity.mjs';
import { collectLocal } from './local-activity.mjs';
import { windowFor, dueDay, claim, isClaimed } from './clock.mjs';
import { summarize } from './brief.mjs';
import { digest } from './digest.mjs';
import { larkClient } from './lark-api.mjs';
import { listenLark, parseLark } from './lark-events.mjs';
import { bindGroup } from './bind.mjs';
import { config, readProfile } from './team-config.mjs';
import { registerLark } from './register.mjs';

const usage = 'npm run team -- github-connect LOGIN | brief [today|yesterday|week] | evidence [today|yesterday|week] | sample | report | preview [today|yesterday|week] [author] | setup | pilot | bind | doctor | listen | serve | send yesterday --confirm';
const help = '在这个群里 @ 我，试试「今天谁做了什么」「昨天」「近7天」「今天 alex」或「近7天 作者 张三」。按 GitHub 账号或 Git 署名筛选。数据只覆盖绑定的仓库，未记录不代表没有工作。';
const periods = ['today', 'yesterday', 'week'];
const identifier = key => createHash('sha256').update(key).digest('hex').slice(0, 32)
  .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-5$3-8$4-$5');

export async function scan(settings, window) {
  const results = [];
  let cursor = 0;
  const signal = AbortSignal.timeout(60_000);
  async function worker() {
    while (cursor < settings.github.length) {
      const index = cursor++;
      const { mode, repo, branches } = settings.github[index];
      try {
        if (mode === 'hybrid') {
          const { collectHybrid } = await import('./hybrid.mjs');
          results[index] = await collectHybrid(repo, { ...window, token: settings.token, signal,
            directory: join(settings.directory, 'cache') });
        } else if (mode === 'ssh') {
          results[index] = await collectSSH(repo, { ...window, directory: join(settings.directory, 'cache') });
        } else if (mode === 'local') {
          results[index] = await collectLocal(repo, { ...window, directory: settings.localDir, branch: branches[0] });
        } else {
          const result = await collectActivity(repo, { ...window, branch: branches, token: settings.token, signal });
          result.failed = result.gaps.some(gap => /^(Commits|PR list).*unavailable/.test(gap));
          results[index] = result;
        }
      } catch {
        results[index] = { repo, branch: branches.join(', ') || mode, commits: [], reviews: [], pulls: [],
          failed: true, gaps: ['Commits unavailable.'] };
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return results;
}

// Never trust a group ID or a command parameter as proof of audience.
export async function verifyChat(client, chatId, pilotOwner) {
  const chat = await client.chatInfo(chatId);
  if (chat.external !== false || chat.chatMode !== 'group' || chat.chatType !== 'private') {
    throw new Error('Only verified private internal groups are supported.');
  }
  if (pilotOwner && (chat.ownerId !== pilotOwner || chat.userCount !== 1 || chat.botCount !== 1)) {
    throw new Error('Pilot locked. Expected only the authorizing owner and this bot. Bind a reviewed team chat explicitly.');
  }
  return chat;
}

export async function setup({
  directory = 'local', onLink, register = registerLark, makeClient = larkClient,
} = {}) {
  const app = await readProfile(directory, 'lark.json') || await register({ directory, onLink });
  if (!app.ownerId) throw new Error('Existing app detected. Use bind as group owner, then serve.');
  const client = makeClient(app);
  await client.botInfo();
  const prior = await readProfile(directory, 'pilot.json');
  if (prior && prior.appId !== app.appId) throw new Error('A different pilot is already configured.');
  const { chatId } = prior || await client.createChat({
    ownerId: app.ownerId, uuid: identifier('pilot:' + app.appId),
  });
  if (!prior) await writeFile(join(directory, 'pilot.json'), JSON.stringify({ appId: app.appId, chatId }) + '\n',
    { mode: 0o600, flag: 'wx' });
  await verifyChat(client, chatId, app.ownerId);
}

// One process per app. Serialize windows to avoid simultaneous writes to the same bare Git cache.
export function team(settings, { client, botOpenId, now = () => new Date(), collect = scan, analyze = summarize } = {}) {
  const { timeZone, dailyAt, directory, appId, chatId, pilotOwner, compact } = settings;
  const cache = new Map();
  let tail = Promise.resolve();
  function reports(command) {
    const time = now();
    const window = windowFor(command, time, timeZone);
    const previous = cache.get(command);
    if (previous?.label === window.label && previous.until > +time) return previous.promise;
    const promise = tail.then(() => collect(settings, window));
    tail = promise.catch(() => {});
    const item = { label: window.label, until: +time + 120000, promise };
    cache.set(command, item);
    promise.catch(() => { if (cache.get(command) === item) cache.delete(command); });
    return promise;
  }
  async function render(command, author) {
    const { label } = windowFor(command, now(), timeZone);
    const rows = await reports(command);
    const failed = rows.every(r => r.failed && !r.commits.length && !r.pulls.length && !r.reviews.length);
    return { rows, failed, text: failed ? 'GitHub 采集失败，无法判断团队进展。请检查仓库权限和网络。'
      : digest(rows, { label, author, compact }) };
  }
  const keyFor = key => [appId, chatId, key].join(':');
  const reserve = (key, ttlMs) => claim(join(directory, 'receipts'), keyFor(key), { now: +now(), ttlMs });
  async function deliver(key, text, replyTo, beforeSend) {
    if (settings.token && text.includes(settings.token)) throw new Error('Credential found in report.');
    await verifyChat(client, chatId, pilotOwner);
    if (beforeSend && !await beforeSend()) return;
    return client.send({ chatId, text, replyTo, uuid: identifier(keyFor(key)) });
  }
  const recent = [];
  async function handle(raw) {
    const event = parseLark(raw, { ...settings, botOpenId });
    if (!event) return;
    const time = +now();
    const created = (raw?.event ?? raw)?.message?.create_time;
    if (created != null && (!/^\d{13}$/.test(String(created)) || Math.abs(time - Number(created)) > 600000)) return;
    const key = 'reply:' + event.messageId;
    if (!await reserve(key)) return;
    while (recent[0]?.time <= time - 60000) recent.shift();
    if (recent.length >= 20 || recent.filter(r => r.user === event.userId).length >= 5) return;
    recent.push({ time, user: event.userId });
    const text = event.command === 'help' ? help : (await render(event.command, event.author)).text;
    return deliver(key, text, event.messageId);
  }
  let sentDay, busy = false, retryAt = 0;
  async function daily() {
    if (!dailyAt || busy || +now() < retryAt) return;
    const day = dueDay(now(), timeZone, dailyAt);
    if (!day || day === sentDay) return;
    busy = true;
    try {
      const key = 'daily:' + day;
      if (await isClaimed(join(directory, 'receipts'), keyFor(key), +now())) {
        sentDay = day;
        return;
      }
      const report = await render('yesterday');
      if (report.failed) throw new Error('No GitHub data. Retrying later.');
      if (day !== dueDay(now(), timeZone, dailyAt)) return;
      // A new group never inherits permission to publish model output.
      // Reserve a separate analysis slot to bound paid work across retries.
      if (settings.aiDaily && pilotOwner && !compact && settings.token && settings.codexBin) {
        await verifyChat(client, chatId, pilotOwner);
        if (await reserve('ai:' + day)) {
          try {
            const text = await analyze(settings, windowFor('yesterday', now(), timeZone), report.rows);
            if (!text || Buffer.byteLength(text) > 3500 || text.includes(settings.token) ||
                text.includes(settings.appSecret) || /<\s*at\b/i.test(text)) throw new Error();
            report.text = text;
          } catch {
            console.error('AI analysis unavailable. Using GitHub activity digest.');
          }
        }
      }
      if (day !== dueDay(now(), timeZone, dailyAt)) return;
      return await deliver(key, report.text, undefined, async () => {
        // Retry read-only preflight failures. Once a send starts its result may be ambiguous.
        const acquired = await reserve(key);
        sentDay = day;
        return acquired;
      });
    } catch (e) {
      retryAt = +now() + 300000;
      throw e;
    } finally { busy = false; }
  }
  async function manual(command) {
    const report = await render(command);
    if (report.failed) throw new Error('Cannot send without GitHub data.');
    const key = 'manual:' + command + ':' + Math.floor(+now() / 300000);
    return deliver(key, report.text, undefined, async () => {
      if (!await reserve(key, 600000)) throw new Error('Already attempted in this five-minute window.');
      return true;
    });
  }
  return { handle, daily, manual, render };
}

export async function reportWindows(settings, now = new Date(), collect = scan) {
  const { timeZone, compact } = settings;
  const snapshots = [];
  // A single SSH refresh supplies a consistent commit history for all tabs.
  // REST needs separate queries because PR state depends on the time window.
  const history = settings.github[0].mode === 'ssh'
    ? await collect(settings, windowFor('week', now, timeZone)) : null;
  for (const command of periods) {
    const window = windowFor(command, now, timeZone);
    const reports = history ? history.map(row => ({
      ...row, commits: row.commits.filter(c => {
        const time = Date.parse(c.committedAt);
        return time >= window.since && time < window.until;
      }),
    })) : await collect(settings, window);
    const { label } = window;
    if (reports.every(r => r.failed)) throw new Error('Could not refresh GitHub. Existing report unchanged.');
    snapshots.push({ command, label, reports, timeZone, text: digest(reports, { label, compact }) });
  }
  return snapshots;
}

async function saveReport(settings) {
  const { reportPage } = await import('./report.mjs');
  const windows = await reportWindows(settings);
  const file = join(settings.directory, 'report.html');
  const temporary = file + '.' + randomUUID();
  await mkdir(settings.directory, { mode: 0o700, recursive: true });
  await writeFile(temporary, reportPage(windows), { flag: 'wx', mode: 0o600 });
  await rename(temporary, file);
  console.log('Private snapshot saved to', file);
  for (const { label, reports } of windows) {
    const missed = reports.filter(r => r.failed).length;
    console.log(label, reports.reduce((total, row) => total + row.commits.length, 0), 'commits,', missed, 'failed repositories');
    if (missed) process.exitCode = 1;
  }
}

function sample() {
  return digest([{
    repo: 'demo-shop/catalog', branch: 'dev', gaps: [],
    commits: [{ author: 'alex', title: '修复移动端筛选条件丢失', sha: '7b11ace3', branch: 'dev' }],
    pulls: [{ author: 'alex', title: '商品列表支持按库存筛选', number: 24, state: 'open', opened: true, checks: '2 success, 1 failure' }],
    reviews: [{ author: 'mei', title: '商品列表支持按库存筛选', number: 24, state: 'CHANGES_REQUESTED' }],
  }], { label: '演示 · 虚构数据' });
}

async function run([command, period, argument, ...extra]) {
  if (command === 'github-connect' && !argument && !extra.length) {
    const { connectGitHub } = await import('./github-connect.mjs');
    const form = await connectGitHub(await config({ command }), period);
    return console.log('Private GitHub setup (15 minutes)\n' + form.url);
  }
  if (['brief','evidence'].includes(command) && !argument && !extra.length && periods.includes(period ?? 'today')) {
    const settings = await config({ command: 'preview' });
    if (!settings.token || !['api', 'hybrid'].includes(settings.github[0]?.mode)) {
      throw new Error('Configure GitHub API or hybrid mode with a read-only token first.');
    }
    const window = windowFor(period ?? 'today', new Date(), settings.timeZone);
    if (command === 'brief') {
      if (!settings.codexBin) throw new Error('Set TEAM_CODEX_BIN to the absolute path of your signed-in Codex CLI.');
      return console.log(await summarize(settings, window, await scan(settings, window)));
    }
    const { saveEvidence } = await import('./insights.mjs');
    const result = await saveEvidence(settings, window, await scan(settings, window));
    console.log('Private local/evidence.json saved. No Lark message sent.', result);
    if (result.failed) process.exitCode = 1;
    return;
  }
  if (extra.length || (!['send','preview'].includes(command) && period != null)) throw new Error(usage);
  if (command === 'sample') return console.log(sample());
  if (command === 'report') return saveReport(await config({ command: 'preview' }));
  if (command === 'bind') {
    const directory = 'local';
    if (await readProfile(directory, 'team.json')) throw new Error('Already paired. Review local/team.json before changing groups.');
    const { appId, appSecret, domain } = await config({ directory, command: 'listen' });
    const saved = await readProfile(directory, 'lark.json');
    const app = { appId, appSecret, domain, ownerId: saved?.appId === appId ? saved.ownerId : null };
    await bindGroup({ directory, app, client: larkClient(app), verify: verifyChat });
    console.log('Paired. Run doctor and check the audience before starting serve.');
    return;
  }
  if (command === 'setup' || command === 'pilot') {
    console.log('Use your organization’s Lark account. Review the five requested permissions. Do not share this link.');
    await setup({ onLink: (url, seconds) => console.log('Open in Lark within ' + seconds + 's\n' + url) });
    if (command === 'setup') return console.log('Private pilot verified. No report sent. Run doctor, then serve.');
  }
  if (!['preview','doctor','serve','send','listen','pilot'].includes(command)
    || (command === 'send' && (argument !== '--confirm' || !periods.includes(period)))
    || (command === 'preview' && (!periods.includes(period ?? 'today')
      || (argument && !/^[\p{L}\p{N}_ -]{1,80}$/u.test(argument))))) throw new Error(usage);
  const settings = await config({ command });
  if (command === 'pilot') {
    if (!settings.pilotOwner) throw new Error('A team group is configured. Use serve after checking its members.');
    settings.dailyAt = '';
  }
  if (command === 'preview') {
    const report = await team(settings).render(period || 'today', argument);
    console.log(report.text);
    if (report.rows.some(r => r.failed)) process.exitCode = 1;
    return;
  }
  const client = larkClient(settings);
  const bot = await client.botInfo();
  let runtime;
  if (command !== 'listen') {
    await verifyChat(client, settings.chatId, settings.pilotOwner);
    runtime = team(settings, { client, botOpenId: bot.openId });
    if (command === 'doctor') {
      const { rows } = await runtime.render('today');
      console.log('Lark identity + private group verified. No message sent. WebSocket and send scope still need a live mention.');
      for (const row of rows) {
        console.log(row.repo, row.failed ? 'FAILED' : 'OK', row.commits.length, 'commits,', row.gaps.length, 'coverage notes');
        if (row.failed) process.exitCode = 1;
      }
      return;
    }
    if (command === 'send') {
      await runtime.manual(period);
      console.log('Lark acknowledged one report.');
      return;
    }
  }
  const listener = await listenLark({ ...settings, onEvent: runtime?.handle || (() => {}) });
  console.log(runtime ? 'Lark ready. Daily delivery ' + (settings.dailyAt || 'off') + ' (' + settings.timeZone + ').'
    : 'Lark connected for event configuration only. Stop before starting serve.');
  const tick = async () => {
    if (listener.getConnectionStatus().state === 'failed') {
      console.error('Lark connection terminated.');
      process.exitCode = 1;
      stop();
      return;
    }
    try {
      if (await runtime?.daily()) console.log('Daily report acknowledged.');
    } catch {
      console.error('Daily delivery failed. Check the group before any manual resend.');
    }
  };
  const timer = setInterval(tick, 30000);
  function stop() {
    clearInterval(timer);
    listener.close();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await tick();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).catch(e => {
    console.error(e.code ? 'Check local files, Node version and SDK installation.' : e.message);
    process.exitCode = 1;
  });
}
