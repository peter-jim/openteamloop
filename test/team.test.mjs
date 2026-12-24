// Exercise the real config, parser, receipt store, scheduler and formatter.
// Only external services are substituted. No test uses a live chat or repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as tick } from 'node:timers/promises';
import { setup, team, verifyChat } from '../src/team.mjs';
import { config, sources } from '../src/team-config.mjs';

const app = { appId: 'cli_0123456789abcdef', appSecret: 'synthetic', domain: 'lark', ownerId: 'ou_owner' };
const botOpenId = 'ou_bot', chatId = 'oc_pilot';
const group = {
  external: false, chatMode: 'group', chatType: 'private',
  ownerId: app.ownerId, userCount: 1, botCount: 1,
};
const repo = 'demo-shop/catalog';
const env = {
  LARK_APP_ID: '', LARK_APP_SECRET: '', LARK_CHAT_ID: '', LARK_ALLOWED_USERS: '',
  GITHUB_MODE: 'api', GITHUB_TOKEN: '', GITHUB_REPOS: repo + '@dev+main', GITHUB_LOCAL_DIR: '',
  TEAM_TIME_ZONE: 'Asia/Shanghai', TEAM_COMPACT: 'false', LARK_DAILY_AT: '09:00',
};
const result = {
  repo, branch: 'dev', gaps: [],
  commits: [{ author: 'alex', sha: 'a'.repeat(40), title: 'Update catalog' },
    { author: 'mei', sha: 'b'.repeat(40), title: 'Fix mobile filter' }],
  reviews: [], pulls: [],
};
const failure = { ...result, failed: true, commits: [], gaps: ['Commits unavailable.'] };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'loop-integration-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const checks = [], deliveries = [], scans = [];
  let time = Date.parse('2026-04-04T01:00:00Z'); // 09:00 in Shanghai
  const now = () => new Date(time);
  const settings = {
    ...app, directory, chatId, allowedUsers: [app.ownerId, 'ou_second'],
    dailyAt: '09:00', timeZone: 'Asia/Shanghai', github: sources(env),
  };
  const client = {
    async chatInfo(id) { checks.push(id); return group; },
    async send(body) { deliveries.push(body); return { messageId: 'om_ack' }; },
  };
  const start = (overrides = {}, collect = async () => [result]) => team({ ...settings, ...overrides }, {
    client, botOpenId, now, collect: async (opts, window) => {
      scans.push(window);
      return collect(opts, window);
    },
  });
  function event(id, command = '今天', userId = app.ownerId, patch = {}) {
    return {
      header: { app_id: app.appId, event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: userId } },
        message: {
          chat_id: chatId, message_id: id, create_time: String(time), chat_type: 'group', message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 ' + command }),
          mentions: [{ key: '@_user_1', id: { open_id: botOpenId } }], ...patch,
        },
      },
    };
  }
  return { directory, event, client, start, checks, deliveries, scans, advance(ms) { time += ms; } };
}

test('setup provisions one private pilot, persists its binding and verifies again on restart', async t => {
  const { directory, client, checks, deliveries } = await fixture(t);
  let registrations = 0, bots = 0, creations = 0;
  const opts = {
    directory,
    async register() {
      registrations++;
      await writeFile(join(directory, 'lark.json'), JSON.stringify(app));
      return app;
    },
    makeClient(profile) {
      assert.deepEqual(profile, app);
      return {
        ...client,
        async botInfo() { bots++; return { openId: botOpenId }; },
        async createChat({ ownerId, uuid }) {
          creations++;
          assert.equal(ownerId, app.ownerId);
          assert.match(uuid, /^[a-f0-9-]{36}$/);
          return { chatId };
        },
      };
    },
  };
  await setup(opts);
  await setup(opts);
  assert.deepEqual([registrations, bots, creations], [1, 2, 1]);
  assert.deepEqual(checks, [chatId, chatId]);
  assert.deepEqual(deliveries, []);
  const file = join(directory, 'pilot.json');
  assert.deepEqual(JSON.parse(await readFile(file)), { appId: app.appId, chatId });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  const pilot = await config({ env, directory, command: 'serve' });
  assert.equal(pilot.pilotOwner, app.ownerId);
  assert.deepEqual(pilot.allowedUsers, [app.ownerId]);
  assert.equal(pilot.chatId, chatId);
  await writeFile(file, JSON.stringify({ appId: 'cli_another', chatId }));
  await assert.rejects(config({ env, directory, command: 'serve' }), /another app/);
  await assert.rejects(setup(opts), /different pilot/);
  assert.equal(creations, 1);
});

test('team bindings use explicit IDs, with strict configuration and preview-only local sources', async t => {
  const { directory } = await fixture(t);
  const manual = {
    ...env, LARK_APP_ID: app.appId, LARK_APP_SECRET: app.appSecret, LARK_CHAT_ID: chatId,
    LARK_ALLOWED_USERS: 'ou_owner, ou_second', TEAM_COMPACT: 'true',
  };
  const load = (patch = {}, command = 'serve') => config({ directory, command, env: { ...manual, ...patch } });
  const settings = await load();
  assert.equal(settings.pilotOwner, null);
  assert.equal(settings.compact, true);
  assert.deepEqual(settings.github, [{ repo, branches: ['dev', 'main'], mode: 'api' }]);
  assert.deepEqual(settings.allowedUsers, ['ou_owner', 'ou_second']);
  for (const patch of [
    { LARK_CHAT_ID: 'wrong' }, { LARK_ALLOWED_USERS: 'ou_owner,other' },
    { LARK_DAILY_AT: '24:01' }, { TEAM_TIME_ZONE: 'Invalid/Test' }, { TEAM_COMPACT: '1' },
    { GITHUB_REPOS: repo + ',' + repo.toUpperCase() }, { GITHUB_REPOS: repo + '@bad..ref' },
    { GITHUB_MODE: 'ssh' }, { GITHUB_MODE: 'unexpected' }, { GITHUB_REPOS: '' },
  ]) await assert.rejects(load(patch));
  const local = { GITHUB_MODE: 'local', GITHUB_LOCAL_DIR: directory, GITHUB_REPOS: repo + '@dev' };
  assert.equal((await load(local, 'preview')).github[0].mode, 'local');
  await assert.rejects(load(local), /preview-only/);
  assert.deepEqual((await load({ GITHUB_REPOS: '' }, 'listen')).github, []);
});

test('fail closed on unknown, open or external groups and on pilot membership drift', async () => {
  const probe = (patch, pilot = app.ownerId) => verifyChat({ chatInfo: async () => ({ ...group, ...patch }) }, chatId, pilot);
  for (const patch of [{ external: true }, { external: undefined }, { chatMode: 'p2p' }, { chatType: 'public' }]) {
    await assert.rejects(probe(patch, null), /private internal/);
  }
  for (const patch of [{ ownerId: 'ou_other' }, { userCount: 2 }, { botCount: 2 }, { botCount: undefined }]) {
    await assert.rejects(probe(patch), /Pilot locked/);
  }
  assert.equal((await probe({ userCount: 3 }, null)).userCount, 3);
});

test('authorized queries share a cached scan but apply separate author filters and delivery checks', async t => {
  const f = await fixture(t);
  const runtime = f.start();
  await runtime.handle(f.event('om_a', '今天 alex'));
  await runtime.handle(f.event('om_b', 'today mei', 'ou_second'));
  assert.equal(f.scans.length, 1);
  assert.deepEqual(f.checks, [chatId, chatId]);
  const [a, b] = f.deliveries;
  assert.equal(a.chatId, chatId);
  assert.equal(a.replyTo, 'om_a');
  assert.equal(b.replyTo, 'om_b');
  assert.notEqual(a.uuid, b.uuid);
  assert.match(a.text, /Update catalog/);
  assert.doesNotMatch(a.text, /Fix mobile filter/);
  assert.match(b.text, /Fix mobile filter/);
  assert.doesNotMatch(b.text, /Update catalog/);
  f.advance(120001);
  await runtime.handle(f.event('om_c'));
  assert.equal(f.scans.length, 2);
  f.client.chatInfo = async () => ({ ...group, external: true });
  await assert.rejects(runtime.handle(f.event('om_d')), /private internal/);
  assert.equal(f.deliveries.length, 3);
});

test('ignore stale, future, unmentioned, wrong-chat and unauthorized events before scanning', async t => {
  const f = await fixture(t);
  const runtime = f.start();
  for (const patch of [
    { mentions: [] }, { chat_id: 'oc_other' }, { create_time: 'not-a-time' },
    { create_time: String(Date.parse('2026-04-04T00:49:59Z')) },
    { create_time: String(Date.parse('2026-04-04T01:10:01Z')) },
  ]) await runtime.handle(f.event('om_ignored', 'today', app.ownerId, patch));
  await runtime.handle(f.event('om_other', 'today', 'ou_stranger'));
  assert.equal(f.deliveries.length, 0);
  await runtime.handle(f.event('om_help', 'help'));
  assert.equal(f.scans.length, 0);
  assert.equal(f.deliveries.length, 1);
  assert.match(f.deliveries[0].text, /今天/);
});

test('a replay across concurrent handlers and a new process gets one reply', async t => {
  const f = await fixture(t);
  const runtime = f.start();
  const message = f.event('om_repeated');
  await Promise.all([runtime.handle(message), runtime.handle(message), f.start().handle(message)]);
  await f.start().handle(message);
  assert.equal(f.scans.length, 1);
  assert.equal(f.deliveries.length, 1);
});

test('cache coalesces parallel reads, serializes windows, expires at midnight and forgets rejection', async t => {
  const f = await fixture(t);
  let concurrent = 0, peak = 0;
  const runtime = f.start({}, async () => {
    peak = Math.max(peak, ++concurrent);
    await tick();
    concurrent--;
    return [result];
  });
  f.advance(15 * 3600000 - 1000);
  await Promise.all(['today', 'today', 'yesterday', 'week'].map(period => runtime.render(period)));
  assert.equal(f.scans.length, 3);
  assert.equal(peak, 1);
  f.advance(2000);
  assert.match((await runtime.render('today')).text, /2026-04-05/);
  assert.equal(f.scans.length, 4);
  let attempts = 0;
  const retry = f.start({}, async () => {
    if (++attempts === 1) throw new Error('Simulated failure');
    return [result];
  });
  await assert.rejects(retry.render('today'), /Simulated failure/);
  assert.equal((await retry.render('today')).failed, false);
  assert.equal(attempts, 2);
});

test('daily observes the local start time, reports yesterday once, survives restarts and rolls over', async t => {
  const f = await fixture(t);
  await f.start({ dailyAt: '' }).daily();
  const runtime = f.start();
  f.advance(-1);
  await runtime.daily();
  assert.equal(f.scans.length, 0);
  f.advance(1);
  await Promise.all([runtime.daily(), runtime.daily(), f.start().daily()]);
  await f.start().daily();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].replyTo, undefined);
  assert.match(f.deliveries[0].text, /昨天 · 2026-04-03/);
  assert.equal(f.scans[0].since.toISOString(), '2026-04-02T16:00:00.000Z');
  assert.equal(f.scans[0].until.toISOString(), '2026-04-03T16:00:00.000Z');
  f.advance(86400000);
  await runtime.daily();
  assert.equal(f.deliveries.length, 2);
  assert.match(f.deliveries[1].text, /昨天 · 2026-04-04/);
});

test('total GitHub failure never sends a daily or manual update, retries on cooldown and explains on request', async t => {
  const f = await fixture(t);
  let healthy = false;
  const runtime = f.start({}, async () => [healthy ? result : failure]);
  await assert.rejects(runtime.daily(), /GitHub data/);
  await assert.rejects(runtime.manual('yesterday'), /GitHub data/);
  assert.equal(f.deliveries.length, 0);
  await runtime.handle(f.event('om_fail', 'yesterday'));
  assert.match(f.deliveries[0].text, /采集失败/);
  healthy = true;
  f.advance(299999);
  await runtime.daily();
  assert.equal(f.deliveries.length, 1);
  f.advance(1);
  await runtime.daily();
  assert.equal(f.deliveries.length, 2);
});

test('ambiguous delivery errors consume the receipt and do not cause automatic duplicate sends', async t => {
  const f = await fixture(t);
  let attempted = 0;
  f.client.send = async () => { attempted++; throw new Error('Ambiguous reply'); };
  const runtime = f.start();
  await assert.rejects(runtime.daily(), /Ambiguous reply/);
  f.advance(301000);
  await runtime.daily();
  await f.start().daily();
  assert.equal(attempted, 1);
});

test('manual submissions are guarded across concurrent calls and restart, report token blocks delivery', async t => {
  const f = await fixture(t);
  const attempts = await Promise.allSettled([f.start().manual('today'), f.start().manual('today')]);
  assert.equal(attempts.filter(row => row.status === 'fulfilled').length, 1);
  await assert.rejects(f.start().manual('today'), /Already attempted/);
  assert.equal(f.deliveries.length, 1);
  f.advance(300000);
  await f.start().manual('today');
  assert.equal(f.deliveries.length, 2);
  await assert.rejects(f.start({ token: 'catalog' }).manual('week'), /Credential/);
  assert.equal(f.deliveries.length, 2);
});

test('per-user rate limit leaves another member free to ask and resets after one minute', async t => {
  const f = await fixture(t);
  const runtime = f.start();
  for (let n = 0; n < 6; n++) await runtime.handle(f.event('om_burst_' + n, 'help'));
  assert.equal(f.deliveries.length, 5);
  await runtime.handle(f.event('om_second', 'help', 'ou_second'));
  assert.equal(f.deliveries.length, 6);
  f.advance(60001);
  await runtime.handle(f.event('om_later', 'help'));
  assert.equal(f.deliveries.length, 7);
});

test('a temporary chat lookup failure does not consume the daily receipt', async t => {
  const f = await fixture(t);
  const runtime = f.start();
  const verify = f.client.chatInfo;
  f.client.chatInfo = async () => { throw new Error('Timeout'); };
  await assert.rejects(runtime.daily(), /Timeout/);
  f.client.chatInfo = verify;
  await runtime.daily();
  assert.equal(f.deliveries.length, 0);
  f.advance(300001);
  await runtime.daily();
  await f.start().daily();
  assert.equal(f.deliveries.length, 1);
});

test('one SSH refresh supplies three half-open views with no cross-day leakage', async () => {
  const { reportWindows } = await import('../src/team.mjs');
  const now = new Date('2026-04-04T01:00:00Z');
  let calls = 0;
  const rows = await reportWindows({ github: [{ mode: 'ssh' }], timeZone: 'Asia/Shanghai' }, now, async () => {
    calls++;
    return [{ ...result, commits: [
      { ...result.commits[0], committedAt: '2026-04-03T16:00:00Z' },
      { ...result.commits[1], committedAt: '2026-04-03T15:59:59Z' },
    ] }];
  });
  assert.equal(calls, 1);
  assert.deepEqual(rows.map(row => row.reports[0].commits.length), [1, 1, 2]);
  assert.doesNotMatch(rows[0].text, /mei/);
  assert.doesNotMatch(rows[1].text, /alex/);
});

test('pairing requires a fresh challenge from the registering owner and redirects the next serve to that group', async t => {
  const { bindGroup } = await import('../src/bind.mjs');
  const f = await fixture(t);
  const { directory } = f;
  await writeFile(join(directory, 'lark.json'), JSON.stringify(app));
  let accept, closed = false;
  const listen = async ({ onEvent }) => {
    accept = onEvent;
    return { close() { closed = true; } };
  };
  await bindGroup({
    directory, app, client: { ...f.client, async botInfo() { return { openId: botOpenId }; } }, listen,
    verify: verifyChat, show(instructions) {
      const code = instructions.split(' ').at(-1);
      accept(f.event('om_1', code, 'ou_other', { chat_id: 'oc_ineligible' }));
      accept(f.event('om_2', 'old-code', app.ownerId, { chat_id: 'oc_old' }));
      accept(f.event('om_3', code, app.ownerId, { chat_id: 'oc_team' }));
    },
  });
  assert.equal(closed, true);
  assert.deepEqual(f.checks, ['oc_team']);
  assert.equal(f.deliveries.length, 0);
  const bound = await config({ env, directory, command: 'serve' });
  assert.equal(bound.chatId, 'oc_team');
  assert.equal(bound.pilotOwner, null);
});

test('manual apps without a registration require the one-use code and verified private group owner', async t => {
  const { bindGroup } = await import('../src/bind.mjs');
  const f = await fixture(t);
  const { directory } = f;
  const manual = { ...app, ownerId: undefined };
  let accept;
  const bindAs = sender => bindGroup({
    directory, app: manual, client: { ...f.client, async botInfo() { return { openId: botOpenId }; } },
    listen: async ({ onEvent }) => { accept = onEvent; return { close() {} }; },
    verify: verifyChat,
    show(instructions) {
      const code = instructions.split(' ').at(-1);
      assert.match(code, /^bind-[a-f0-9]{32}$/);
      accept(f.event('om_4', code, sender));
    },
  });
  await assert.rejects(bindAs('ou_wrong'), /owner of the target group/);
  await bindAs(app.ownerId);
  const settings = await config({ env: { ...env, LARK_APP_ID: app.appId, LARK_APP_SECRET: app.appSecret }, directory, command: 'serve' });
  assert.equal(settings.chatId, chatId);
  assert.equal(settings.pilotOwner, null);
  assert.deepEqual(f.deliveries, []);
});

test('scheduled pilot analysis is preflighted once, deduplicated and isolated from chat and rebound groups', async t => {
  const f = await fixture(t);
  let analyses = 0;
  const run = options => team({
    directory: f.directory, timeZone: 'Asia/Shanghai', dailyAt: '09:00', appId: app.appId,
    appSecret: 'fixtureSecret', chatId, pilotOwner: app.ownerId, token: 'fixtureToken',
    aiDaily: true, codexBin: '/fake/codex', ...options,
  }, {
    client: f.client, now: () => new Date('2026-04-04T01:00Z'), collect: async () => [result],
    analyze: async (settings, window, rows) => {
      assert.ok(f.checks.length > 0);
      assert.equal(rows[0], result);
      assert.equal(window.since.toISOString(), '2026-04-02T16:00:00.000Z');
      analyses++;
      return 'Reviewed summary';
    },
  });
  await run().render('today');
  assert.equal(analyses, 0);
  await run().daily();
  await run().daily();
  assert.equal(analyses, 1);
  assert.deepEqual(f.deliveries.map(d => d.text), ['Reviewed summary']);
  await run({ pilotOwner: null, chatId: 'oc_team' }).daily();
  await run({ compact: true, chatId: 'oc_small' }).daily();
  assert.equal(analyses, 1);
  assert.equal(f.deliveries.length, 3);
});

test('model failure keeps the scheduled GitHub digest and never forwards diagnostics', async t => {
  const f = await fixture(t);
  const runtime = team({
    directory: f.directory, timeZone: 'Asia/Shanghai', dailyAt: '09:00', appId: app.appId, chatId,
    pilotOwner: app.ownerId, aiDaily: true, codexBin: '/fake/codex', token: 'sensitiveFixture',
  }, {
    now: () => new Date('2026-04-04T01:00Z'), collect: async () => [result],
    client: f.client, analyze: async () => { throw new Error('sensitiveFixture'); },
  });
  await runtime.daily();
  assert.equal(f.deliveries.length, 1);
  assert.match(f.deliveries[0].text, /GitHub 进展/);
  assert.doesNotMatch(f.deliveries[0].text, /sensitiveFixture/);
});
