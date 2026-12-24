const receive = 'im.message.receive_v1';
const validId = value => typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value);

// The only user-supplied parameter is a GitHub login or a Git author.
const periods = [
  ['week', /(?:最近|过去|近)\s*(?:7|七)\s*天|(?:最近|过去|近)?一周|周报|\b(?:(?:last|past)\s+)?7\s*days?\b|\bweek(?:ly)?\b/i],
  ['yesterday', /昨天|昨日|\byesterday\b/i],
  ['today', /今天|今日|日报|\btoday\b|\bdaily\b/i],
];

function query(text) {
  const help = { command: 'help' };
  if (text.length > 240) return help;
  const normalized = text.normalize('NFKC').trim();
  // Match the entire period first. Names may themselves contain words such as
  // "Week" and must not change the window or go through natural-language cleanup.
  const signed = normalized.match(/^(.+?) +(?:作者|author)(?: +(.+))?$/iu);
  if (signed) {
    const period = periods.find(([, pattern]) => signed[1].match(pattern)?.[0] === signed[1]);
    const author = signed[2] ?? '';
    if (!period || !/^[\p{L}\p{N}_][\p{L}\p{N}_ -]{0,79}$/u.test(author)) return help;
    return { command: period[0], author };
  }
  const input = normalized.replace(/[?!。.]+$/, '').trim();
  const period = periods.find(([, pattern]) => pattern.test(input));
  if (!period) return help;
  const [command, pattern] = period;
  const remaining = input.replace(pattern, ' ')
    .replace(/^(?:请|帮我|查一下|看看|总结一下|总结|\s)+/u, '')
    .replace(/(?:团队|大家|谁|都|的|工作|进展|进度|日报|周报|总结|[做干]了些?(?:什么|啥)|\s)+$/u, '')
    .replace(/^what did\s+(.+?)\s+do$/i, '$1')
    .replace(/^(?:the team|everyone|who did what|what happened)$/i, '').trim();
  if (!remaining) return { command };
  if (/^(?:help|today|yesterday|week|by|for)$/i.test(remaining)) return help;
  const author = remaining.replace(/^(?:by|for)\s+/i, '').replace(/^@/, '');
  if (author.length > 39 || !/^[a-z\d]+(?:-[a-z\d]+)*$/i.test(author)) return help;
  return { command, author };
}

export function parseLark(raw, { appId, botOpenId, chatId, allowedUsers = [] }) {
  // The SDK flattens the v2 header and event before dispatching.
  const header = raw?.header ?? raw;
  const event = raw?.event ?? raw;
  const { sender, message } = event ?? {};
  const userId = sender?.sender_id?.open_id;
  if (!validId(appId) || !validId(botOpenId) || !validId(chatId) ||
      header?.app_id !== appId || (header.event_type != null && header.event_type !== receive) ||
      sender?.sender_type !== 'user' || !validId(userId) || userId === botOpenId ||
      !Array.isArray(allowedUsers) || (allowedUsers.length && !allowedUsers.includes(userId)) ||
      message?.chat_type !== 'group' || message.chat_id !== chatId ||
      message.message_type !== 'text' || !validId(message.message_id) ||
      !Array.isArray(message.mentions) || typeof message.content !== 'string') return null;
  let text;
  try {
    text = JSON.parse(message.content)?.text;
  } catch {
    return null;
  }
  if (typeof text !== 'string') return null;
  const keys = new Set(message.mentions.filter(m => m?.id?.open_id === botOpenId).map(m => m.key));
  const body = text.replace(/@_user_\d+/g, key => keys.has(key) ? ' ' : key);
  if (body === text) return null;
  return { messageId: message.message_id, userId, chatId, ...query(body) };
}

export async function listenLark({ appId, appSecret, domain = 'lark', onEvent, log = console.info, sdk }) {
  if (!validId(appId) || typeof appSecret !== 'string' || !appSecret || /\s/.test(appSecret) ||
      !['lark', 'feishu'].includes(domain) || typeof onEvent !== 'function' || typeof log !== 'function') {
    throw new Error('Invalid Lark listener configuration.');
  }
  // The pinned SDK otherwise returns silently without invoking any callbacks.
  if (!sdk && !/^cli_[\da-fA-F]{16}$/.test(appId)) throw new Error('Invalid Lark app ID.');
  const lark = sdk ?? await import('@larksuiteoapi/node-sdk');
  // SDK errors can include message bodies, credentials or a signed WebSocket URL.
  const noop = () => {};
  const logger = { error: noop, warn: noop, info: noop, debug: noop, trace: noop };
  let client, timer, closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try {
      client?.close({ force: true });
    } catch {
      log('Lark connection could not be closed.');
    }
  }
  try {
    const eventDispatcher = new lark.EventDispatcher({ logger }).register({
      [receive](raw) {
        // Acknowledge immediately. GitHub requests may take longer than 3 s.
        setImmediate(async () => {
          if (closed) return;
          try {
            await onEvent(raw);
          } catch {
            log('Lark event processing failed.');
          }
        });
      },
    });
    // SDK start() schedules a connection. Only onReady confirms the handshake.
    await new Promise((resolve, reject) => {
      timer = setTimeout(reject, 30_000);
      client = new lark.WSClient({
        appId, appSecret, logger, autoReconnect: true,
        domain: domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
        handshakeTimeoutMs: 15_000, wsConfig: { pingTimeout: 30 },
        onReady: resolve,
        onReconnecting: () => log('Lark reconnecting.'),
        onReconnected: () => log('Lark reconnected.'),
        onError() {
          log('Lark connection failed. Check credentials and subscription settings.');
          reject();
        },
      });
      Promise.resolve(client.start({ eventDispatcher })).catch(reject);
    });
  } catch {
    close();
    throw new Error('Lark handshake failed. Check network, domain and app credentials.');
  } finally {
    clearTimeout(timer);
  }
  return { close, getConnectionStatus: () => client.getConnectionStatus() };
}
