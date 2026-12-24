const isId = (value, prefix) => typeof value === 'string' && value.startsWith(prefix)
  && /^[A-Za-z0-9_-]{1,128}$/.test(value.slice(prefix.length));

function checkChat(chatId) {
  if (!isId(chatId, 'oc_')) throw new Error('Expected a Lark chat ID.');
}

function checkUuid(uuid) {
  if (typeof uuid !== 'string' || !/^[a-zA-Z0-9._:-]{1,50}$/.test(uuid)) {
    throw new Error('Expected a stable Lark request UUID.');
  }
}

function memberCount(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function failure(status, code) {
  const details = [];
  if (Number.isInteger(status) && status >= 100 && status <= 599) details.push('HTTP ' + status);
  if (Number.isSafeInteger(code) && code !== 0) details.push('code ' + code);
  return new Error('Lark request failed' + (details.length ? ' (' + details.join(', ') + ')' : '')
    + '. Check connectivity, app credentials, scopes and chat membership.');
}

export function larkClient({ appId, appSecret, domain = 'lark', fetchImpl = fetch, now = Date.now } = {}) {
  if (domain !== 'lark' && domain !== 'feishu') throw new Error('Expected lark or feishu.');
  if (!isId(appId, 'cli_') || typeof appSecret !== 'string' || !appSecret || /\s/.test(appSecret)) {
    throw new Error('Check the Lark app ID and secret.');
  }
  const origin = domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
  let cached, pending;

  async function request(path, payload, token) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (token) headers.Authorization = 'Bearer ' + token;
    let response, result;
    try {
      response = await fetchImpl(origin + '/open-apis/' + path, {
        method: payload ? 'POST' : 'GET', headers, body: JSON.stringify(payload),
        redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      result = await response.json();
    } catch {
      // Fetch and parser exceptions can contain headers, URLs or response excerpts.
      throw failure(response?.status);
    }
    if (!response.ok || result?.code !== 0) {
      if (token && cached?.token === token &&
          (response.status === 401 || [99991663, 99991665].includes(result?.code))) {
        cached = undefined;
      }
      throw failure(response.status, result?.code);
    }
    return result;
  }

  async function refresh() {
    const started = now();
    const { tenant_access_token: token, expire } = await request('auth/v3/tenant_access_token/internal', {
      app_id: appId, app_secret: appSecret,
    });
    if (typeof token !== 'string' || !token || /\s/.test(token)
        || !Number.isFinite(expire) || expire <= 0) throw failure();
    cached = { token, until: started + Math.max(0, expire - 60) * 1000 };
    return token;
  }

  async function accessToken() {
    if (cached && now() < cached.until) return cached.token;
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  }

  async function botInfo() {
    const { bot } = await request('bot/v3/info', undefined, await accessToken());
    if (!isId(bot?.open_id, 'ou_')) throw failure();
    return { openId: bot.open_id, name: typeof bot.app_name === 'string' ? bot.app_name : '' };
  }

  async function chatInfo(chatId) {
    checkChat(chatId);
    const { data } = await request('im/v1/chats/' + chatId + '?user_id_type=open_id', undefined, await accessToken());
    if (typeof data?.name !== 'string') throw failure();
    return {
      name: data.name,
      external: typeof data.external === 'boolean' ? data.external : undefined,
      chatMode: typeof data.chat_mode === 'string' ? data.chat_mode : undefined,
      chatType: typeof data.chat_type === 'string' ? data.chat_type : undefined,
      ownerId: (!data.owner_id_type || data.owner_id_type === 'open_id') && isId(data.owner_id, 'ou_')
        ? data.owner_id : undefined,
      userCount: memberCount(data.user_count),
      botCount: memberCount(data.bot_count),
    };
  }

  async function createChat({ ownerId, uuid } = {}) {
    if (!isId(ownerId, 'ou_')) throw new Error('Expected the app authorizer’s Lark open ID.');
    checkUuid(uuid);
    // Only the authorizer is invited. Lark automatically adds the creating bot.
    const path = 'im/v1/chats?user_id_type=open_id&set_bot_manager=false&uuid=' + encodeURIComponent(uuid);
    const { data } = await request(path, {
      name: 'OpenTeamLoop · Pilot',
      owner_id: ownerId, user_id_list: [ownerId],
      chat_mode: 'group', chat_type: 'private', external: false,
      membership_approval: 'approval_required',
    }, await accessToken());
    if (!isId(data?.chat_id, 'oc_') || (data.owner_id != null && data.owner_id !== ownerId)
        || (data.chat_type != null && data.chat_type !== 'private')
        || (data.external != null && data.external !== false)) throw failure();
    return { chatId: data.chat_id };
  }

  async function send({ chatId, text, uuid, replyTo } = {}) {
    checkChat(chatId);
    checkUuid(uuid);
    if (replyTo !== undefined && !isId(replyTo, 'om_')) throw new Error('Invalid Lark reply target.');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 3500
        || /<\s*at\b/i.test(text) || text.includes(appSecret)) {
      throw new Error('Expected plain text within 3500 UTF-8 bytes, without mentions or credentials.');
    }
    const token = await accessToken();
    if (text.includes(token)) throw new Error('Remove Lark credentials before sending.');
    const payload = { msg_type: 'text', content: JSON.stringify({ text }), uuid };
    // Reply routing is determined by the message ID from the trusted inbound event.
    const { data } = replyTo
      ? await request('im/v1/messages/' + replyTo + '/reply', payload, token)
      : await request('im/v1/messages?receive_id_type=chat_id', { ...payload, receive_id: chatId }, token);
    if (!isId(data?.message_id, 'om_')) throw failure();
    return { messageId: data.message_id };
  }

  return { botInfo, chatInfo, createChat, send };
}
