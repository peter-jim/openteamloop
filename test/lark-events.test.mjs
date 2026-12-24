import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { listenLark, parseLark } from '../src/lark-events.mjs';

const config = { appId: 'cli_0123456789abcdef', botOpenId: 'ou_bot', chatId: 'oc_project' };
const eventType = 'im.message.receive_v1';
const identity = { messageId: 'om_1', userId: 'ou_alex', chatId: config.chatId };
function event(command = '今天') {
  return {
    app_id: config.appId, event_type: eventType,
    sender: { sender_type: 'user', sender_id: { open_id: identity.userId } },
    message: {
      message_id: identity.messageId, chat_id: config.chatId, chat_type: 'group', message_type: 'text',
      mentions: [{ key: '@_user_1', id: { open_id: config.botOpenId } }],
      content: JSON.stringify({ text: '@_user_1 ' + command }),
    },
  };
}

test('only extract a fixed command, identity and optional GitHub login', () => {
  for (const [query, command, author] of [
    ['今天谁做了什么？', 'today'], ['请帮我看看今日进展', 'today'], ['大家昨天干了啥', 'yesterday'],
    ['昨日团队都干了什么', 'yesterday'], ['昨天 peter-jim', 'yesterday', 'peter-jim'],
    ['peter-jim 今天做了什么', 'today', 'peter-jim'], ['近 7 天', 'week'],
    ['最近一周的工作总结', 'week'], ['过去七天 @dev-2', 'week', 'dev-2'],
    ['TODAY', 'today'], ['What did the team do yesterday?', 'yesterday'], ['Who did what today?', 'today'],
    ['What did Alex do today?', 'today', 'Alex'], ['week for zoe', 'week', 'zoe'],
    ['last 7 days by alex', 'week', 'alex'], ['yesterday @alex', 'yesterday', 'alex'],
    ['help', 'help'], ['', 'help'], ['请帮我删掉仓库', 'help'],
    ['today someone/repo', 'help'], ['昨天 https://github.com/a/b', 'help'],
    ['today @', 'help'], ['today alice bob', 'help'], ['today --repo', 'help'],
    ['today ' + 'a'.repeat(40), 'help'], ['today ' + ' '.repeat(1000), 'help'],
  ]) {
    assert.deepEqual(parseLark(event(query), config), {
      ...identity, command, ...(author ? { author } : {}),
    }, query);
  }
});

test('explicit author syntax supports Git signatures without expanding the command surface', () => {
  for (const [input, command, author] of [
    ['今天 作者 张三', 'today', '张三'],
    ['近7天 作者 Alex Smith', 'week', 'Alex Smith'],
    ['yesterday author Alex_W', 'yesterday', 'Alex_W'],
    ['today AUTHOR Alex Week', 'today', 'Alex Week'],
    ['last 7 days author dev-2', 'week', 'dev-2'],
    ['昨天 作者 团队进展', 'yesterday', '团队进展'],
  ]) {
    assert.deepEqual(parseLark(event(input), config), { ...identity, command, author });
  }
  for (const input of [
    '今天 作者', 'today author', 'today who author Alex', 'today author --repo',
    'today author team/repo', '近7天 作者 @张三', '今天 作者 Alex\nSmith',
    'today author abc@example.com', 'yesterday author ' + 'x'.repeat(81),
  ]) {
    assert.deepEqual(parseLark(event(input), config), { ...identity, command: 'help' }, input);
  }
});

test('accept v2 envelopes and filter by open_id from this app', () => {
  const { sender, message, ...header } = event();
  const raw = { schema: '2.0', header, event: { sender, message } };
  assert.deepEqual(parseLark(raw, { ...config, allowedUsers: ['ou_alex'] }),
    { ...identity, command: 'today' });
  for (const allowedUsers of [['ou_bob'], 'ou_alex', null]) {
    assert.equal(parseLark(raw, { ...config, allowedUsers }), null);
  }
  assert.equal(parseLark(raw, { ...config, botOpenId: undefined }), null);
});

test('ignore private chats, other apps/groups, bots, spoofed mentions and malformed messages', () => {
  for (const patch of [
    { chat_type: 'p2p' }, { chat_id: 'oc_other' }, { message_type: 'post' },
    { message_id: '' }, { message_id: '../private' }, { mentions: [] }, { mentions: null },
    { mentions: [{ key: '@_user_1', id: { open_id: 'ou_other' } }] },
    { content: '{"text":"@_user_11 today"}' }, { content: '{"text":"@bot today"}' },
    { content: 'not JSON' }, { content: 'null' }, { content: '{"text":3}' },
  ]) {
    assert.equal(parseLark({ ...event(), message: { ...event().message, ...patch } }, config), null);
  }
  for (const patch of [
    { app_id: 'cli_other' }, { app_id: undefined }, { event_type: 'im.message.read_v1' },
    { sender: { ...event().sender, sender_type: 'app' } }, { sender: { sender_type: 'user' } },
    { sender: { sender_type: 'user', sender_id: { open_id: config.botOpenId } } },
  ]) {
    assert.equal(parseLark({ ...event(), ...patch }, config), null);
  }
  assert.equal(parseLark(null, config), null);
});

// No credentials or live WebSocket needed. Simulate the SDK returning from
// start() before it calls onReady or onError.
function setup(options = {}) {
  const logs = [], closed = [];
  let connection, handle;
  const sdk = {
    Domain: { Lark: 1, Feishu: 0 },
    EventDispatcher: class {
      constructor({ logger }) { logger.debug('sensitive message'); }
      register(handlers) { return handlers; }
    },
    WSClient: class {
      constructor(params) { connection = params; }
      async start({ eventDispatcher }) { handle = eventDispatcher[eventType]; }
      getConnectionStatus() { return { state: 'connected' }; }
      close(params) { closed.push(params); }
    },
  };
  const listening = listenLark({
    appId: config.appId, appSecret: 'sensitive', sdk,
    onEvent() {}, log: msg => logs.push(msg), ...options,
  });
  return { logs, closed, connection, handle, listening };
}

test('wait for the Lark handshake, ACK before work, suppress SDK data and close once', async () => {
  const calls = [];
  const { logs, closed, connection, handle, listening } = setup({
    async onEvent(raw) { calls.push(raw); throw new Error('sensitive'); },
  });
  let ready = false;
  listening.then(() => { ready = true; });
  await tick();
  assert.equal(ready, false);
  assert.equal(connection.domain, 1);
  connection.logger.error('sensitive connection');
  connection.onReady();
  const listener = await listening;
  assert.equal(listener.getConnectionStatus().state, 'connected');
  assert.equal(handle(event()), undefined);
  assert.equal(calls.length, 0);
  await tick();
  assert.deepEqual(calls, [event()]);
  assert.deepEqual(logs, ['Lark event processing failed.']);
  listener.close();
  listener.close();
  assert.deepEqual(closed, [{ force: true }]);
  handle(event());
  await tick();
  assert.equal(calls.length, 1);
});

test('restrict endpoint selection and discard SDK error content on handshake failure', async () => {
  const { logs, closed, connection, listening } = setup({ domain: 'feishu' });
  assert.equal(connection.domain, 0);
  connection.onError(new Error('sensitive'));
  await assert.rejects(listening, /^Error: Lark handshake failed\./);
  assert.deepEqual(closed, [{ force: true }]);
  assert.doesNotMatch(logs.join(' '), /sensitive/);
  const invalid = setup({ domain: 'https://not-lark.invalid' });
  await assert.rejects(invalid.listening, /Invalid Lark listener/);
  assert.equal(invalid.connection, undefined);
  await assert.rejects(setup({ appId: 'cli_wrong', sdk: undefined }).listening, /Invalid Lark app ID/);
});
