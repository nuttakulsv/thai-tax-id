// npm run demo   a tax invoice form that fills itself in. It asks the real services.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { lookup, TaxIdError, vat, type Taxpayer } from '../src/index.ts';

const page = readFileSync(new URL('demo.html', import.meta.url));
const options = { baseUrl: process.env.TAX_ID_BASE_URL };
type Buyer = Pick<Taxpayer, 'taxId' | 'name' | 'address' | 'vat' | 'branch'>;
const cache = new Map<string, { until: number; buyer: Buyer }>(); // use Redis or your database when you have more than one server

async function find(id: string): Promise<Buyer> {
  const hit = cache.get(id);
  if (hit && hit.until > Date.now()) return hit.buyer;
  // The VAT service alone is enough for most companies, and the e-Tax service sometimes takes 5 seconds.
  const branch = await vat(id, 0, options).catch((e) => {
    if (e.code === 'invalid_id') throw e;
    return null;
  });
  const all = branch ? null : await lookup(id, options);
  const buyer: Buyer = branch ? { taxId: branch.taxId, name: branch.name, address: branch.address, vat: true, branch } : all!;
  if (cache.size > 1000) cache.clear();
  // Keep an incomplete answer for a moment only.
  cache.set(id, { buyer, until: Date.now() + (all && Object.keys(all.errors).length ? 10_000 : 24 * 3600_000) });
  return buyer;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const send = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
  if (!url.pathname.startsWith('/api/tax-id/')) return send(404, { error: 'not_found' });
  try {
    send(200, await find(decodeURIComponent(url.pathname.slice('/api/tax-id/'.length))));
  } catch (e) {
    const code = e instanceof TaxIdError ? e.code : e instanceof URIError ? 'invalid_id' : 'unavailable';
    send(code === 'invalid_id' ? 400 : 502, { error: code });
  }
});
let port = Number(process.env.PORT ?? 3000);
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code !== 'EADDRINUSE') throw e;
  server.listen(++port, '127.0.0.1');
});
server.on('listening', () => console.log(`เปิดในเบราว์เซอร์: http://localhost:${port}`));
server.listen(port, '127.0.0.1');
