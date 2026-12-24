import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const validToken = token => typeof token === 'string' && /^github_pat_[A-Za-z0-9_]{30,240}$/.test(token);
const reposFor = github => github.map(({ repo }) => repo.toLowerCase()).sort();

export async function loadToken(directory, github) {
  const file = join(directory, 'github.json');
  let info;
  try { info = await lstat(file); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!info.isFile() || (info.mode & 0o077)) throw new Error('Require a private local/github.json file (0600).');
  const { readFile } = await import('node:fs/promises');
  let data;
  try { data = JSON.parse(await readFile(file, 'utf8')); } catch {}
  if (!validToken(data?.token) || JSON.stringify(data?.repositories) !== JSON.stringify(reposFor(github))) {
    throw new Error('GitHub profile does not match these repositories. Check local/github.json.');
  }
  return data.token;
}

// A short-lived loopback form. Only the verified account can be stored.
// An organization can still require approval before private repositories are visible.
export async function connectGitHub({ directory, github }, owner, { fetchImpl = fetch, lifetime = 900000 } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner ?? '') || !github?.length ||
      github.some(g => !['hybrid', 'ssh', 'api'].includes(g.mode))) {
    throw new Error('Specify your GitHub login and configure the repository list first.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Private directory required.');
  await chmod(directory, 0o700);
  const path = '/' + randomBytes(28).toString('hex');
  let host, timer, busy = false, saved = false;
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!host || req.headers.host !== host || req.url !== path || saved) return res.writeHead(404).end();
    const page = msg => res.end('<!doctype html><html lang="en"><meta charset="utf-8">' +
      '<title>OpenTeamLoop · GitHub</title><h1>OpenTeamLoop · GitHub</h1>' + msg + '</html>');
    if (req.method === 'GET') return page('<p>Local setup for ' + owner + ' · ' + github.length +
      ' repositories. Use a fine-grained read-only token.</p>' +
      '<form action="' + path + '" method="post" autocomplete="off">' +
      '<label>GitHub token <input name="token" type="password" required maxlength="260" autocomplete="off"></label>' +
      '<button type="submit">Verify and save locally</button></form>');
    if (req.method !== 'POST' || req.headers.origin !== 'http://' + host ||
        req.headers['content-type'] !== 'application/x-www-form-urlencoded' ||
        !/^\d{1,4}$/.test(req.headers['content-length'] ?? '') ||
        Number(req.headers['content-length']) > 1024 || busy) return res.writeHead(403).end();
    busy = true;
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return page('<p>Invalid request.</p>');
      }
      const token = new URLSearchParams(body).get('token');
      if (!validToken(token)) return page('<p>Invalid token format. Nothing saved.</p>');
      const result = await fetchImpl('https://api.github.com/user', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15000), redirect: 'error',
      });
      if (!result.ok || (await result.json()).login?.toLowerCase() !== owner.toLowerCase()) {
        return page('<p>Could not verify this account. Nothing saved.</p>');
      }
      const record = { owner, token, repositories: reposFor(github), expires: result.headers.get('github-authentication-token-expiration') };
      await writeFile(join(directory, 'github.json'), JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 });
      saved = true;
      page('<p>GitHub account verified. Saved locally. You can close this page.</p>');
      server.close();
    } catch (error) {
      page(error.code === 'EEXIST' ? '<p>Existing profile kept. No changes.</p>' : '<p>Setup failed. Check network and profile permissions.</p>');
    } finally { busy = false; }
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  host = '127.0.0.1:' + server.address().port;
  timer = setTimeout(() => server.close(), lifetime);
  server.once('close', () => clearTimeout(timer));
  return { url: 'http://' + host + path, close: () => server.close() };
}
