#!/usr/bin/env node
// Fixed assets, request-context gate, security headers and input-free POST reads.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { createAdminUiHandler } from '../server/admin-ui.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';

let checks = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const ingress = createIngressPolicy({ origins: ['http://nostalgex.example.test:8080'], allowLanHttp: true });
const handler = await createAdminUiHandler({ ingress });
const server = createServer((req, res) => { if (!handler(req, res)) { res.writeHead(404); res.end(); } });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
function ask(path, headers = {}, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, agent: false,
      headers: { Host: 'nostalgex.example.test:8080', ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }); req.on('error', reject); req.end(body);
  });
}
try {
  const page = await ask('/admin/'); equal(page.status, 200); equal(page.headers['cache-control'], 'no-store');
  equal(page.headers['referrer-policy'], 'no-referrer'); equal(page.headers['x-frame-options'], 'DENY');
  equal(page.headers['content-security-policy'].includes("script-src 'self'"), true);
  equal(page.headers['content-security-policy'].includes('unsafe-inline'), false);
  equal(page.headers['content-security-policy'].includes("form-action 'none'"), true);
  equal(page.text.includes('type="password"'), true); equal(page.text.includes('type="module"'), true);
  equal((await ask('/admin/app.mjs')).headers['content-type'], 'application/javascript; charset=utf-8');
  equal((await ask('/admin/style.css')).status, 200);
  equal((await ask('/admin/', {}, 'HEAD')).text, '');
  const redirect = await ask('/admin'); equal(redirect.status, 308); equal(redirect.headers.location, '/admin/');
  for (const path of ['/admin/../credentials.json', '/admin/%2e%2e/credentials.json', '/admin/index.html', '/admin/?secret=fixture', '/admin/unknown']) equal((await ask(path)).status, 404);
  equal((await ask('/admin/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 200);
  equal((await ask('/admin/', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  equal((await ask('/admin/', { Host: 'evil.example.test', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 403);
  equal((await ask('/admin/', { Origin: 'http://evil.example.test', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 403);
  equal((await ask('/admin/', { 'Sec-Fetch-Site': ['cross-site', 'cross-site'], 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 400);
  equal((await ask('/admin/app.mjs', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).status, 403);
  equal((await ask('/admin/', { Host: 'evil.example.test' })).status, 403);
  equal((await ask('/admin/', { 'X-Forwarded-Proto': 'https' })).status, 400);
  equal((await ask('/admin/', { Origin: 'http://evil.example.test' })).status, 403);
  equal((await ask('/admin/', {}, 'POST')).status, 405);
  equal((await ask('/admin/', { 'Content-Length': '2' }, 'GET', '{}')).status, 413);
  equal((await ask('/admin/' + 'x'.repeat(1024))).status, 414);
  console.log(`server-admin-ui smoke: ${checks} checks passed (fixed assets, context, CSP, no cache, traversal/body rejection)`);
} finally { server.close(); server.closeAllConnections(); await once(server, 'close'); }
