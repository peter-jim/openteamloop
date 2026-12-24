import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const accounts = 'accounts.larksuite.com';

function verificationLink(url) {
  const parsed = new URL(url);
  const params = parsed.searchParams;
  if (parsed.origin !== 'https://open.larksuite.com' || parsed.username || parsed.password ||
      parsed.pathname !== '/page/launcher' || parsed.hash || params.has('clientID') ||
      params.getAll('user_code').length !== 1 || !params.get('user_code') ||
      params.getAll('createOnly').length !== 1 || params.get('createOnly') !== 'true') {
    throw new Error('Invalid Lark verification link.');
  }
  return parsed.href;
}

async function authorize(lark, onLink) {
  const controller = new AbortController();
  // Let registerLark remove the reservation if the operator stops the CLI.
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let displayed, result;
  try {
    result = await lark.registerApp({
      domain: accounts, larkDomain: accounts, createOnly: true, signal: controller.signal,
      appPreset: { name: 'OpenTeamLoop' },
      addons: {
        preset: false,
        scopes: { tenant: [
          'im:chat:create', 'im:chat:read', 'im:message:send_as_bot',
          'im:message.group_at_msg:readonly', 'application:bot.basic_info:read',
        ] },
        events: { items: { tenant: ['im.message.receive_v1'] } },
      },
      onQRCodeReady({ url, expireIn }) {
        if (displayed || !Number.isSafeInteger(expireIn) || expireIn <= 0) {
          throw new Error('Invalid Lark verification response.');
        }
        // The SDK calls this synchronously and does not await the return value.
        displayed = Promise.resolve(onLink(verificationLink(url), expireIn))
          .then(() => true, () => { controller.abort(); return false; });
      },
    });
    if (!await displayed) throw new Error();
  } catch (error) {
    // SDK/URL errors can include the single-use link and device credentials.
    if (error?.code === 'abort') throw new Error('Lark registration cancelled.');
    if (error?.code === 'expired_token') throw new Error('Lark verification expired.');
    if (error?.code === 'access_denied') throw new Error('Lark verification was denied.');
    throw new Error('Lark registration failed. Check connectivity and the international Lark account.');
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
  const { client_id: appId, client_secret: appSecret, user_info: user } = result ?? {};
  const ownerId = user?.open_id;
  if (user?.tenant_brand !== 'lark' || typeof ownerId !== 'string' || !/^ou_[a-z0-9_-]{1,128}$/i.test(ownerId) ||
      typeof appId !== 'string' || !/^cli_[a-z0-9_-]{1,128}$/i.test(appId) ||
      typeof appSecret !== 'string' || !appSecret || /\s/.test(appSecret)) {
    throw new Error('Lark did not confirm the international tenant, owner open ID and app credentials.');
  }
  return { appId, appSecret, ownerId, domain: 'lark' };
}

export async function registerLark({ directory = 'local', onLink, sdk } = {}) {
  if (typeof onLink !== 'function') throw new TypeError('A verification link callback is required.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const state = await lstat(directory);
  if (!state.isDirectory() || (state.mode & 0o777) !== 0o700) {
    throw new Error('Use a private directory (0700) for Lark credentials.');
  }
  const destination = join(directory, 'lark.json');
  const pending = join(directory, '.lark-register.pending');
  // Reserve this directory before requesting a new app, even across processes.
  const file = await open(pending, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('A Lark registration is pending in this directory.');
    throw error;
  });
  try {
    if (await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) throw new Error('Lark credentials already exist. Refusing to overwrite them.');
    const credentials = await authorize(sdk ?? await import('@larksuiteoapi/node-sdk'), onLink);
    await file.writeFile(JSON.stringify(credentials) + '\n');
    await file.sync();
    // Publish only a complete file. link fails if a file appeared during authorization.
    await link(pending, destination);
    return credentials;
  } finally {
    await file.close();
    await unlink(pending);
  }
}
