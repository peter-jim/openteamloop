import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, stat, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import * as lark from '@larksuiteoapi/node-sdk';
import { registerLark } from '../src/register.mjs';

const base = 'https://open.larksuite.com/page/launcher?user_code=MOCK-ONLY';
const verification = { url: base + '&createOnly=true', expireIn: 600 };
const result = {
  client_id: 'cli_example', client_secret: 'mock-secret',
  user_info: { open_id: 'ou_example', tenant_brand: 'lark' },
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'otl-register-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'local');
}

function mockSdk(response = result, info = verification) {
  return { async registerApp(options) {
    options.onQRCodeReady(info);
    return response;
  } };
}

test('official SDK uses Lark only, minimal bot scopes and a create-only launcher (mock HTTP)', async t => {
  const directory = await fixture(t);
  const requests = [];
  t.mock.method(lark.defaultHttpInstance, 'post', async (url, body) => {
    const params = Object.fromEntries(new URLSearchParams(body));
    requests.push({ url, params });
    if (params.action === 'begin') return { verification_uri_complete: base, device_code: 'mock-device' };
    // The SDK re-polls once on seeing a Lark brand.
    if (requests.length === 2) return { user_info: { tenant_brand: 'lark' } };
    return result;
  });
  const links = [];
  const credentials = await registerLark({ directory, onLink: (...args) => links.push(args) });
  assert.equal(requests.length, 3);
  for (const { url } of requests) assert.equal(url, 'https://accounts.larksuite.com/oauth/v1/app/registration');
  assert.equal(requests[0].params.request_user_info, 'open_id');
  assert.equal(links.length, 1);
  const [[url, expireIn]] = links;
  assert.equal(expireIn, 600);
  const params = new URL(url).searchParams;
  assert.equal(params.get('name'), 'OpenTeamLoop');
  assert.equal(params.get('user_code'), 'MOCK-ONLY');
  assert.equal(params.get('createOnly'), 'true');
  assert.equal(params.has('clientID'), false);
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(params.get('addons'), 'base64url'))), {
    preset: false,
    scopes: { tenant: [
      'im:chat:create', 'im:chat:read', 'im:message:send_as_bot',
      'im:message.group_at_msg:readonly', 'application:bot.basic_info:read',
    ] },
    events: { items: { tenant: ['im.message.receive_v1'] } },
  });
  assert.deepEqual(credentials, {
    appId: 'cli_example', appSecret: 'mock-secret', ownerId: 'ou_example', domain: 'lark',
  });
  const path = join(directory, 'lark.json');
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), credentials);
  assert.deepEqual(await readdir(directory), ['lark.json']);
});

test('rejects untrusted or update links before showing them and never exposes SDK errors', async t => {
  const directory = await fixture(t);
  const onLink = t.mock.fn();
  for (const url of [
    verification.url.replace('https:', 'http:'),
    verification.url.replace('open.larksuite.com', 'open.feishu.cn'),
    verification.url.replace('open.larksuite.com', 'open.larksuite.com.example.org'),
    verification.url.replace('open.larksuite.com', 'token@open.larksuite.com'),
    verification.url.replace('launcher', 'other'),
    base, verification.url + '&clientID=cli_other', verification.url + '&createOnly=false', 'bad-url',
  ]) {
    await assert.rejects(registerLark({ directory, onLink, sdk: mockSdk(result, { url, expireIn: 1 }) }),
      /Lark registration failed/);
  }
  assert.equal(onLink.mock.callCount(), 0);
  for (const code of ['expired_token', 'access_denied', 'unexpected']) {
    const sdk = { registerApp() { throw { code, description: base, secret: result.client_secret }; } };
    await assert.rejects(registerLark({ directory, onLink, sdk }), error => {
      assert.doesNotMatch(error.stack, /mock-secret|MOCK-ONLY|user_code/);
      return true;
    });
  }
  await assert.rejects(registerLark({ directory, sdk: mockSdk(), onLink: async () => { throw new Error(base); } }),
    /Lark registration failed/);
  assert.deepEqual(await readdir(directory), []);
});

test('an unconfirmed brand, owner or credential never reaches disk', async t => {
  const directory = await fixture(t);
  for (const override of [
    { user_info: undefined }, { user_info: { tenant_brand: 'lark' } },
    { user_info: { open_id: 'ou_owner' } }, { user_info: { open_id: 'ou_owner', tenant_brand: 'feishu' } },
    { user_info: { tenant_brand: 'lark', open_id: 'invalid' } }, { client_id: null }, { client_secret: ' ' },
  ]) {
    await assert.rejects(registerLark({ directory, onLink() {}, sdk: mockSdk({ ...result, ...override }) }),
      /did not confirm/);
  }
  assert.deepEqual(await readdir(directory), []);
});

test('only one concurrent caller starts registration and existing credentials are never replaced', async t => {
  const directory = await fixture(t);
  const onLink = t.mock.fn();
  const start = () => registerLark({ directory, onLink, sdk: mockSdk() });
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, start));
  assert.equal(attempts.filter(v => v.status === 'fulfilled').length, 1);
  await assert.rejects(start(), /already exist/);
  assert.equal(onLink.mock.callCount(), 1);

  const other = await fixture(t);
  const path = join(other, 'lark.json');
  await assert.rejects(registerLark({ directory: other, onLink: () => writeFile(path, 'original'), sdk: mockSdk() }),
    { code: 'EEXIST' });
  assert.equal(await readFile(path, 'utf8'), 'original');
});

test('refuses non-private directories and symbolic links before requesting a new app', async t => {
  const directory = await fixture(t);
  const onLink = t.mock.fn();
  const sdk = mockSdk();
  const root = join(directory, '..');
  await symlink(root, directory);
  await assert.rejects(registerLark({ directory, onLink, sdk }), /private directory/);
  await chmod(root, 0o755);
  await assert.rejects(registerLark({ directory: root, onLink, sdk }), /private directory/);
  assert.equal(onLink.mock.callCount(), 0);
});

test('interrupting the registration prompt releases its reservation for a fresh link', async t => {
  const directory = await fixture(t);
  const before = process.listenerCount('SIGINT');
  const sdk = { registerApp({ signal }) {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject({ code: 'abort' }), { once: true });
      process.emit('SIGINT');
    });
  } };
  await assert.rejects(registerLark({ directory, onLink() {}, sdk }), /cancelled/);
  assert.equal(process.listenerCount('SIGINT'), before);
  assert.deepEqual(await readdir(directory), []);
});
