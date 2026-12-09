import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { parseLedger, summarize, type BotSummary } from './summary.js';

/**
 * Read-only dashboard server. By design it cannot trade or leak a key:
 *  - it never loads .env and holds no broker or wallet;
 *  - it only answers GET, from a fixed list of routes (no path from the URL ever reaches the disk);
 *  - it only accepts requests addressed to localhost, which also blocks DNS rebinding
 *    (a hostile web page resolving its own domain to 127.0.0.1).
 */

const ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

export async function loadBots(dataDir: string, now = Date.now()): Promise<{ bots: BotSummary[]; errors: string[] }> {
  const files = (await readdir(dataDir).catch(() => [])).filter((f) => /^ledger-.+\.jsonl$/.test(f));
  const bots: BotSummary[] = [];
  const errors: string[] = [];
  for (const f of files) {
    try {
      bots.push(summarize(f, parseLedger(await readFile(join(dataDir, f), 'utf8')), now));
    } catch (err) {
      errors.push(`${f}: ${err instanceof Error ? err.message : String(err)}`); // one bad file must not hide the others
    }
  }
  bots.sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0));
  return { bots, errors };
}

export function createDashboard(dataDir: string): Server {
  return createServer((req, res) => {
    const send = (status: number, type: string, body: string | Buffer) => {
      res.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(body);
    };
    const handle = async () => {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '');
      if (host !== 'localhost' && host !== '127.0.0.1') return send(403, 'text/plain', 'localhost only');
      if (req.method !== 'GET') return send(405, 'text/plain', 'read-only');
      const path = (req.url ?? '/').split('?')[0]!;
      if (path === '/api/bots') return send(200, 'application/json', JSON.stringify({ now: Date.now(), ...(await loadBots(dataDir)) }));
      const asset = Object.hasOwn(ASSETS, path) ? ASSETS[path] : undefined;
      if (!asset) return send(404, 'text/plain', 'not found');
      return send(200, asset.type, await readFile(new URL(`./public/${asset.file}`, import.meta.url)));
    };
    handle().catch((err: unknown) => {
      console.error('dashboard error:', err);
      if (!res.headersSent) send(500, 'text/plain', 'internal error');
    });
  });
}
