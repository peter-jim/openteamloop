import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const resources = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/core.js', ['core.js', 'text/javascript']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

export function demoServer() {
  return createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
    const route = resources.get(req.url.split('?')[0]);
    if (!route) return res.writeHead(404).end();
    const [name, mime] = route;
    try {
      const data = await readFile(new URL('../public/' + name, import.meta.url));
      res.writeHead(200, {'Content-Type': mime + '; charset=utf-8'}).end(data);
    } catch {
      res.writeHead(500).end('Unable to load this resource.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  demoServer().listen(port, '127.0.0.1', () => console.log('OpenTeamLoop → http://127.0.0.1:' + port));
}
