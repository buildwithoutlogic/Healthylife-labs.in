// Local test server for computers where `wrangler dev` cannot start (the Workers runtime needs a
// recent Microsoft Visual C++ Redistributable on Windows).
//
//   npm run dev:node            then open http://localhost:8787
//
// Runs the REAL Worker (src/worker.js) in Node: /api/* goes to its fetch handler with a SQLite
// stand-in for D1 (same migrations, file .wrangler/node-dev.sqlite); everything else is served from
// dist/public the way Cloudflare static assets do (404.html for unknown pages, _headers applied).
// For local testing only: it is not how production runs.
import http from 'node:http';
import { readFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { join, extname, normalize, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker.js';
import { FakeD1 } from '../tests/d1-sqlite.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'dist', 'public');
const PORT = Number(process.env.PORT || 8787);
const DB_FILE = process.env.DEV_DB || join(ROOT, '.wrangler', 'node-dev.sqlite');
mkdirSync(dirname(DB_FILE), { recursive: true });

// Vars as in wrangler.json
const cfg = JSON.parse(readFileSync(join(ROOT, 'wrangler.json'), 'utf8'));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};
// Global headers from _headers ("/*" block only, which is all the file has)
function globalHeaders() {
  const out = {};
  const f = join(PUBLIC, '_headers');
  if (!existsSync(f)) return out;
  let inAll = false;
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { inAll = line.trim() === '/*'; continue; }
    const m = inAll && line.trim().match(/^([^:]+):\s*(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const ASSETS = {
  async fetch(request) {
    const url = new URL(request.url);
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return new Response('Bad request', { status: 400 }); }
    const file = resolveFile(p);
    const headers = globalHeaders();
    if (!file) {
      return new Response(readFileSync(join(PUBLIC, '404.html')), { status: 404, headers: { ...headers, 'Content-Type': TYPES['.html'] } });
    }
    return new Response(readFileSync(file), { status: 200, headers: { ...headers, 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' } });
  }
};
function resolveFile(p) {
  if (p.split('/').some(s => s === '..' || s.startsWith('.'))) return null;   // no hidden files, no traversal
  const base = normalize(join(PUBLIC, p));
  if (base !== PUBLIC && !base.startsWith(PUBLIC + sep)) return null;
  if (p.endsWith('/_headers')) return null;
  for (const c of [base, base + '.html', join(base, 'index.html')]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

const env = { ...cfg.vars, DB: new FakeD1(DB_FILE), ASSETS };

http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : null;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    headers.set('CF-Connecting-IP', req.socket.remoteAddress || '127.0.0.1');
    const request = new Request(`http://${req.headers.host || 'localhost:' + PORT}${req.url}`, {
      method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    if (req.url.startsWith('/api/')) console.log(`${req.method} ${req.url} -> ${response.status}`);
  } catch (e) {
    console.error('[dev-node]', e);
    res.writeHead(500, { 'Content-Type': 'text/plain' }).end('dev server error');
  }
}).listen(PORT, () => console.log(`HealthyLife local test server (real Worker code, SQLite D1 stand-in): http://localhost:${PORT}\nDatabase file: ${DB_FILE}`));
