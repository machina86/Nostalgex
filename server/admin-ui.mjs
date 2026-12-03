// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { readFile } from 'node:fs/promises';
import { IngressError } from './ingress.mjs';

export async function createAdminUiHandler({ ingress }) {
  const assets = new Map();
  for (const [path, file, type] of [
    ['/admin/', 'index.html', 'text/html'], ['/admin/app.mjs', 'app.mjs', 'application/javascript'], ['/admin/style.css', 'style.css', 'text/css'],
  ]) assets.set(path, { body: await readFile(new URL('./admin-ui/' + file, import.meta.url)), type });
  return function handle(request, response) {
    if (request.url !== '/admin' && !request.url?.startsWith('/admin/')) return false;
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
    function reject(status, code) {
      response.writeHead(status, { ...headers, 'Content-Type': 'application/json', Connection: 'close' });
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: { code } }));
      return true;
    }
    try {
      // Only fixed assets below can be served. Map their context check to a
      // fixed API target; no caller path is used to resolve files or bypass TLS,
      // effective-peer, Host, Origin, duplicate-header or attempt checks.
      // The fixed public document must accept top-level returns from Plex.
      // API calls and asset fetches still require the original Fetch Metadata.
      let rawHeaders = request.rawHeaders;
      const sites = rawHeaders.filter((_, i) => i % 2 === 0 && rawHeaders[i].toLowerCase() === 'sec-fetch-site');
      if (request.url === '/admin/' && request.method === 'GET' && sites.length === 1
          && request.headers['sec-fetch-mode'] === 'navigate' && request.headers['sec-fetch-dest'] === 'document'
          && ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site'])) {
        rawHeaders = rawHeaders.map((value, i) => i % 2 === 1 && rawHeaders[i - 1].toLowerCase() === 'sec-fetch-site' ? 'none' : value);
      }
      ingress.authorize({ socket: request.socket, rawHeaders, method: request.method, url: '/api/v1/admin/page' });
      if (request.url.length > 1024) return reject(414, 'uri_too_long');
      if (!['GET', 'HEAD'].includes(request.method)) return reject(405, 'method_not_allowed');
      if (request.headers['transfer-encoding'] !== undefined || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) return reject(413, 'body_not_allowed');
      if (request.url === '/admin') { response.writeHead(308, { ...headers, Location: '/admin/' }); response.end(); return true; }
      const asset = assets.get(request.url);
      if (!asset) return reject(404, 'not_found');
      response.writeHead(200, { ...headers, 'Content-Type': asset.type + '; charset=utf-8', 'Content-Length': asset.body.length });
      response.end(request.method === 'HEAD' ? undefined : asset.body);
    } catch (error) { reject(error instanceof IngressError ? error.status : 503, error instanceof IngressError ? error.code : 'server_unavailable'); }
    return true;
  };
}
