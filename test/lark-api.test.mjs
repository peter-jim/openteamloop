import { test } from 'node:test';
import assert from 'node:assert/strict';
import { larkClient } from '../src/lark-api.mjs';

const config = { appId: 'cli_example', appSecret: 'fixture-secret' };
const auth = { code: 0, tenant_access_token: 'fixture-token', expire: 7200 };
const bot = { code: 0, bot: { open_id: 'ou_example', app_name: 'Test bot' } };
const chat = { code: 0, data: {
  name: 'Test chat', chat_mode: 'group', chat_type: 'private', external: false,
  owner_id: 'ou_owner', owner_id_type: 'open_id', user_count: '1', bot_count: '1', description: 'private',
} };
const sent = { code: 0, data: { message_id: 'om_sent', body: 'private' } };
const message = { chatId: 'oc_example', text: '今日更新\nFix "a" → "b"', uuid: 'daily-123' };
const tokenPath = '/open-apis/auth/v3/tenant_access_token/internal';

function fixture(responses, overrides = {}) {
  const calls = [];
  const fetchImpl = async (href, options) => {
    calls.push({ url: new URL(href), ...options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  };
  return { calls, client: larkClient({ ...config, ...overrides, fetchImpl }) };
}

test('concurrent probes share one token, return selected fields and use fixed Lark endpoints', async () => {
  const { calls, client } = fixture([auth, bot, chat]);
  const [identity, group] = await Promise.all([client.botInfo(), client.chatInfo(message.chatId)]);
  assert.deepEqual(identity, { openId: 'ou_example', name: 'Test bot' });
  assert.deepEqual(group, {
    name: 'Test chat', chatMode: 'group', chatType: 'private', external: false,
    ownerId: 'ou_owner', userCount: 1, botCount: 1,
  });
  assert.equal(calls[2].url.search, '?user_id_type=open_id');
  assert.deepEqual(calls.map(c => [c.method, c.url.pathname]), [
    ['POST', tokenPath], ['GET', '/open-apis/bot/v3/info'], ['GET', '/open-apis/im/v1/chats/oc_example'],
  ]);
  assert.deepEqual(JSON.parse(calls[0].body), { app_id: config.appId, app_secret: config.appSecret });
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://open.larksuite.com');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.headers.Authorization, call.method === 'GET' ? 'Bearer fixture-token' : undefined);
    if (call.method === 'GET') assert.equal(call.body, undefined);
  }
});

test('partial group metadata cannot be mistaken for confirmed owner or membership', async () => {
  const { client } = fixture([auth, { code: 0, data: {
    name: 'Chat', owner_id_type: 'union_id', owner_id: 'ou_unknown', user_count: '', bot_count: null,
  } }]);
  const group = await client.chatInfo(message.chatId);
  for (const key of ['external', 'chatMode', 'chatType', 'ownerId', 'userCount', 'botCount']) {
    assert.equal(group[key], undefined);
  }
});

test('pilot creation invites only the authorizer and never grants the bot manager access', async () => {
  const { client, calls } = fixture([auth, { code: 0, data: { ...chat.data, chat_id: 'oc_pilot' } }]);
  assert.deepEqual(await client.createChat({
    ownerId: 'ou_owner', uuid: 'pilot:123', user_id_list: ['ou_other'], bot_id_list: ['cli_other'],
    chat_type: 'public', external: true,
  }), { chatId: 'oc_pilot' });
  assert.equal(calls.length, 2);
  const create = calls[1];
  assert.equal(create.method, 'POST');
  assert.equal(create.redirect, 'error');
  assert.equal(create.headers.Authorization, 'Bearer fixture-token');
  assert.equal(create.url.origin + create.url.pathname, 'https://open.larksuite.com/open-apis/im/v1/chats');
  assert.deepEqual(Object.fromEntries(create.url.searchParams), {
    user_id_type: 'open_id', set_bot_manager: 'false', uuid: 'pilot:123',
  });
  assert.deepEqual(JSON.parse(create.body), {
    name: 'OpenTeamLoop · Pilot', owner_id: 'ou_owner', user_id_list: ['ou_owner'],
    chat_mode: 'group', chat_type: 'private', external: false, membership_approval: 'approval_required',
  });
});

test('pilot creation refuses missing authorization data, invalid UUIDs and unsafe responses', async () => {
  const { client, calls } = fixture([]);
  for (const options of [
    {}, { ownerId: 'on_other', uuid: 'abc' }, { ownerId: 'ou_owner' }, { ownerId: 'ou_owner', uuid: 'a&b=1' },
  ]) await assert.rejects(client.createChat(options));
  assert.equal(calls.length, 0);
  for (const patch of [{ owner_id: 'ou_other' }, { external: true }, { chat_type: 'public' }, { chat_id: '' }]) {
    const testCase = fixture([auth, { code: 0, data: { chat_id: 'oc_pilot', ...patch } }]);
    await assert.rejects(testCase.client.createChat({ ownerId: 'ou_owner', uuid: 'pilot' }), /request failed/);
    assert.equal(testCase.calls.length, 2);
  }
});

test('Feishu sends text to a chat or replies to an event, preserving the supplied UUID', async () => {
  const { client, calls } = fixture([auth, sent, sent], { domain: 'feishu' });
  assert.deepEqual(await client.send(message), { messageId: 'om_sent' });
  assert.deepEqual(await client.send({ ...message, uuid: 'reply-1', replyTo: 'om_example' }), { messageId: 'om_sent' });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://open.feishu.cn');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    if (call.url.pathname !== tokenPath) assert.equal(call.headers.Authorization, 'Bearer fixture-token');
  }
  const content = JSON.stringify({ text: message.text });
  assert.equal(calls[1].url.pathname + calls[1].url.search, '/open-apis/im/v1/messages?receive_id_type=chat_id');
  assert.deepEqual(JSON.parse(calls[1].body), {
    msg_type: 'text', content, receive_id: message.chatId, uuid: message.uuid,
  });
  assert.equal(calls[2].url.pathname, '/open-apis/im/v1/messages/om_example/reply');
  assert.deepEqual(JSON.parse(calls[2].body), { msg_type: 'text', content, uuid: 'reply-1' });
});

test('tokens refresh before expiry and after an explicit invalidation without replaying the failed send', async () => {
  let time = 0;
  const next = { ...auth, tenant_access_token: 'next-token' };
  const { calls, client } = fixture([auth, bot, bot, next, { code: 99991663 }, auth, sent], { now: () => time });
  await client.botInfo();
  time = 7_139_999;
  await client.botInfo();
  time++;
  await assert.rejects(client.send(message), /99991663/);
  assert.equal(calls.length, 5);
  assert.equal(calls[4].headers.Authorization, 'Bearer next-token');
  await client.send(message);
  assert.equal(calls[5].url.pathname, tokenPath);
  assert.equal(calls[6].headers.Authorization, 'Bearer fixture-token');
  assert.equal(calls[4].body, calls[6].body);
});

test('rejects unexpected API destinations and unsafe requests locally', async () => {
  for (const domain of ['https://example.org', '__proto__', 'Lark', '', null]) {
    assert.throws(() => larkClient({ ...config, domain }), /lark or feishu/);
  }
  assert.throws(() => larkClient({ ...config, appSecret: '' }), /app ID/);
  const { client, calls } = fixture([]);
  await assert.rejects(client.chatInfo('oc_other/path'));
  for (const patch of [
    { chatId: '../target' }, { replyTo: 'om_other?x=y' }, { replyTo: '' }, { uuid: '' },
    { uuid: 'x'.repeat(51) }, { text: '   ' }, { text: '测'.repeat(1167) },
    { text: '<at user_id="all">All</at>' }, { text: config.appSecret },
  ]) await assert.rejects(client.send({ ...message, ...patch }));
  assert.equal(calls.length, 0);
});

test('accepts exactly 3500 UTF-8 bytes and refuses to include the access token in text', async () => {
  const { client, calls } = fixture([auth, sent]);
  await client.send({ ...message, text: '测'.repeat(1166) + 'ok' });
  await assert.rejects(client.send({ ...message, text: auth.tenant_access_token }), /credentials/);
  assert.equal(calls.length, 2);
});

test('failures drop URLs, upstream data, credentials and nested errors, preserving numeric diagnostics', async () => {
  const privateText = 'private fixture-secret oc_example fixture-token';
  for (const [reply, expected] of [
    [new Error(privateText), /request failed/],
    [new Response(privateText, { status: 502 }), /HTTP 502/],
    [Response.json({ code: 1234, msg: privateText }, { status: 403 }), /HTTP 403, code 1234/],
    [Response.json({ code: 1234, msg: privateText }), /HTTP 200, code 1234/],
    [{ code: privateText }, /HTTP 200/],
    [{ code: 0, data: { message_id: privateText } }, /request failed/],
    [{ data: sent.data }, /request failed/],
  ]) {
    const { client, calls } = fixture([auth, reply]);
    await assert.rejects(client.send(message), error => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.stack, /private|fixture-|oc_example/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(calls.length, 2);
  }
});

test('failed authentication does not poison the next request or expose partial data as success', async () => {
  const { client, calls } = fixture([{ code: 0 }, auth, { code: 0 }, { code: 0, data: {} }, bot]);
  await assert.rejects(client.botInfo());
  await assert.rejects(client.botInfo());
  await assert.rejects(client.chatInfo(message.chatId));
  assert.equal((await client.botInfo()).openId, 'ou_example');
  assert.equal(calls.filter(call => call.url.pathname === tokenPath).length, 2);
});
