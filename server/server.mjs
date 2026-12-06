// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createServer } from 'node:http';
import { loadIdentity } from './identity.mjs';

export async function createStatusServer({ dataDirectory, name = 'Nostalgex Server', now = Date.now, handler, rokuStatus }) {
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Invalid server name');
  }
  const id = await loadIdentity(dataDirectory);
  const server = createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, async (request, response) => {
    function send(code, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extra,
      });
      response.end(request.method === 'HEAD' ? undefined : text);
    }
    function fail(code, error, extra = {}) {
      send(code, { error: { code: error } }, { Connection: 'close', ...extra });
    }
    try {
      if (handler && await handler(request, response)) return;
      // Status and unknown routes never buffer an uploaded body.
      if (request.headers['transfer-encoding'] || (request.headers['content-length'] && request.headers['content-length'] !== '0')) {
        return fail(413, 'body_not_allowed');
      }
      if (request.url.length > 1024) return fail(414, 'uri_too_long');
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return fail(405, 'method_not_allowed', { Allow: 'GET, HEAD' });
      }
      if (request.url === '/api/v1/status') {
        const roku = rokuStatus?.(request);
        return send(200, {
          service: 'nostalgex', apiVersion: 1,
          server: { id, name: name.trim() },
          serverTime: Math.floor(now() / 1000),
          readiness: { state: roku?.ready ? 'ready' : 'setup_required', ready: Boolean(roku?.ready) },
          pairing: { required: true, available: Boolean(roku?.ready) },
          capabilities: roku ? [roku.capability] : [],
        });
      }
      if (request.url.startsWith('/api/v1/status?')) return fail(400, 'query_not_allowed');
      return fail(404, 'not_found');
    } catch {
      if (!response.headersSent) fail(503, 'server_unavailable');
      else response.destroy();
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  server.keepAliveTimeout = 2000;
  server.maxRequestsPerSocket = 100;
  server.maxConnections = 64;
  return server;
}
