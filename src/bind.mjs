import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listenLark, parseLark } from './lark-events.mjs';

// A one-use, owner-only pairing challenge. Never print chat contents or
// accept an ID from a message. No messages leave this mode.
export async function bindGroup({ directory, app, client, verify, listen = listenLark, show = console.log }) {
  if (!app?.appId || !app.appSecret) throw new Error('Connect a Lark app before pairing.');
  const bot = await client.botInfo();
  const challenge = 'bind-' + randomBytes(16).toString('hex');
  let finish;
  const selected = new Promise(resolve => { finish = resolve; });
  const listener = await listen({ ...app, onEvent(raw) {
    const message = (raw?.event ?? raw)?.message;
    const chatId = message?.chat_id;
    const request = parseLark(raw, { appId: app.appId, botOpenId: bot.openId, chatId, allowedUsers: app.ownerId ? [app.ownerId] : [] });
    if (!request || !/^oc_[a-z0-9_-]+$/i.test(chatId)) return;
    const text = JSON.parse(message.content).text.replace(/@_user_\d+/g, '').trim();
    if (text === challenge) finish(request);
  } });
  const timer = setTimeout(() => finish(null), 300000);
  try {
    show('Only in a private internal group authorized for every repository, mention this bot with ' + challenge);
    const request = await selected;
    if (!request) throw new Error('Pairing timed out.');
    const { chatId, userId } = request;
    const chat = await verify(client, chatId);
    // Existing apps may lack a registration owner. Require both the secret
    // displayed in the local terminal and the verified owner of the chat.
    if (!app.ownerId && chat.ownerId !== userId) {
      throw new Error('The owner of the target group must present the pairing code.');
    }
    await writeFile(join(directory, 'team.json'), JSON.stringify({ appId: app.appId, chatId }) + '\n',
      { flag: 'wx', mode: 0o600 });
  } finally {
    clearTimeout(timer);
    listener.close();
  }
}
