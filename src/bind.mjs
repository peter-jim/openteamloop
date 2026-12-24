import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listenLark, parseLark } from './lark-events.mjs';

// A one-use, owner-only pairing challenge. Never print chat contents or
// accept an ID from a message. No messages leave this mode.
export async function bindGroup({ directory, app, client, verify, listen = listenLark, show = console.log }) {
  if (!app?.ownerId) throw new Error('Pairing requires an app registered with setup.');
  const bot = await client.botInfo();
  const challenge = 'bind-' + randomBytes(6).toString('hex');
  let finish;
  const selected = new Promise(resolve => { finish = resolve; });
  const listener = await listen({ ...app, onEvent(raw) {
    const message = (raw?.event ?? raw)?.message;
    const chatId = message?.chat_id;
    const request = parseLark(raw, { appId: app.appId, botOpenId: bot.openId, chatId, allowedUsers: [app.ownerId] });
    if (!request || !/^oc_[a-z0-9_-]+$/i.test(chatId)) return;
    const text = JSON.parse(message.content).text.replace(/@_user_\d+/g, '').trim();
    if (text === challenge) finish(chatId);
  } });
  const timer = setTimeout(() => finish(null), 300000);
  try {
    show('Only in a private internal group authorized for every repository, mention this bot with ' + challenge);
    const chatId = await selected;
    if (!chatId) throw new Error('Pairing timed out.');
    await verify(client, chatId);
    await writeFile(join(directory, 'team.json'), JSON.stringify({ appId: app.appId, chatId }) + '\n',
      { flag: 'wx', mode: 0o600 });
  } finally {
    clearTimeout(timer);
    listener.close();
  }
}
