import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { loadToken } from './github-connect.mjs';
import { dueDay } from './clock.mjs';

async function optional(path) {
  try { return await readFile(path, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return '';
    throw new Error('Cannot read local configuration.');
  }
}

export async function readProfile(directory, file) {
  const text = await optional(join(directory, file));
  if (!text) return null;
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid local profile. Check local/lark.json and local/pilot.json.'); }
}

const split = value => value ? value.split(',').map(s => s.trim()) : [];

export function sources(env) {
  const mode = env.GITHUB_MODE || 'api';
  const items = split(env.GITHUB_REPOS);
  if (!['ssh','hybrid','api','local'].includes(mode) || !items.length || items.length > 12) {
    throw new Error('Set GITHUB_MODE and 1–12 GITHUB_REPOS in .env. See .env.example.');
  }
  const repos = new Set();
  if (mode === 'local' && (items.length !== 1 || !env.GITHUB_LOCAL_DIR)) {
    throw new Error('Local preview needs one repository and GITHUB_LOCAL_DIR.');
  }
  return items.map(item => {
    const [repo, refs, ...extra] = item.split('@');
    const branches = refs == null ? [] : refs.split('+');
    if (!/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo) || /\/\.{1,2}$/.test(repo)
      || repos.has(repo.toLowerCase()) || extra.length || branches.length > 5
      || branches.some(b => !/^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,150}$/u.test(b)
          || /\.\.|\/\/|[./]$|\/\.|\.lock(?:\/|$)/i.test(b))
      || (['ssh','hybrid'].includes(mode) && branches.length) || (mode === 'local' && branches.length > 1)) {
      throw new Error('Invalid or duplicate repository or branch for GITHUB_MODE. See .env.example.');
    }
    repos.add(repo.toLowerCase());
    return { repo, branches, mode };
  });
}

export async function config({ env = process.env, directory = 'local', command } = {}) {
  const settings = { ...parseEnv(await optional('.env')), ...env };
  const timeZone = settings.TEAM_TIME_ZONE || 'Asia/Shanghai';
  const dailyAt = settings.LARK_DAILY_AT || '';
  try { dueDay(new Date(), timeZone, dailyAt || '00:00'); }
  catch { throw new Error('Check TEAM_TIME_ZONE and LARK_DAILY_AT (HH:MM).'); }
  if (!['true', 'false', '', undefined].includes(settings.TEAM_COMPACT)) {
    throw new Error('TEAM_COMPACT must be true or false.');
  }
  if (!['true', 'false', '', undefined].includes(settings.TEAM_AI_DAILY)) {
    throw new Error('TEAM_AI_DAILY must be true or false.');
  }
  const base = {
    codexBin: settings.TEAM_CODEX_BIN || '', aiDaily: settings.TEAM_AI_DAILY === 'true',
    directory, timeZone, dailyAt, compact: settings.TEAM_COMPACT === 'true',
    github: command === 'listen' ? [] : sources(settings),
    token: settings.GITHUB_TOKEN, localDir: settings.GITHUB_LOCAL_DIR,
  };
  if (!base.token && ['api','hybrid'].includes(base.github[0]?.mode) && command !== 'github-connect') {
    base.token = await loadToken(directory, base.github);
  }
  if (['preview', 'github-connect'].includes(command)) return base;
  if (base.github[0]?.mode === 'local') throw new Error('Unpublished Git snapshots are preview-only.');
  const manual = settings.LARK_APP_ID || settings.LARK_APP_SECRET;
  const app = manual ? {
    domain: settings.LARK_DOMAIN || 'lark', appId: settings.LARK_APP_ID, appSecret: settings.LARK_APP_SECRET,
  } : await readProfile(directory, 'lark.json');
  if (!app?.appId || !app.appSecret) throw new Error('Run setup or configure LARK_APP_ID and LARK_APP_SECRET.');
  const { appId, appSecret, domain } = app;
  if (command === 'listen') return { ...base, appId, appSecret, domain };
  const bound = !settings.LARK_CHAT_ID ? await readProfile(directory, 'team.json') : null;
  if (bound && (bound.appId !== appId || !bound.chatId)) throw new Error('Invalid team binding.');
  const pilot = !manual && !settings.LARK_CHAT_ID && !bound ? await readProfile(directory, 'pilot.json') : null;
  if (pilot && (pilot.appId !== appId || !app.ownerId)) throw new Error('Pilot belongs to another app.');
  const chatId = settings.LARK_CHAT_ID || bound?.chatId || pilot?.chatId;
  const allowedUsers = pilot ? [app.ownerId] : split(settings.LARK_ALLOWED_USERS);
  if (!/^oc_[a-z\d_-]+$/i.test(chatId) || allowedUsers.some(id => !/^ou_[a-z\d_-]+$/i.test(id))) {
    throw new Error('Check LARK_CHAT_ID and LARK_ALLOWED_USERS, or finish setup.');
  }
  return { ...base, appId, appSecret, domain, chatId, allowedUsers, pilotOwner: pilot ? app.ownerId : null };
}
