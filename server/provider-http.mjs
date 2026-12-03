// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError } from './ingress.mjs';
import { ProviderMaintenanceError } from './provider-maintenance.mjs';

export function createProviderMaintenanceHandler({ ingress, sessions, maintenance }) {
  const authorize = createAdminRequestAuthorizer({ ingress, sessions });
  const paths = new Map([['/api/v1/admin/provider/status', 'GET'], ['/api/v1/admin/provider/revalidate', 'POST']]);
  return function handle(request, response) {
    const path = request.url?.split('?')[0];
    if (!paths.has(path)) return false;
    function send(code, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra }); response.end(text);
    }
    try {
      authorize(request); // Mandatory browser context, current session and CSRF.
      const statusRead = path === '/api/v1/admin/provider/status';
      if (statusRead ? !['GET', 'POST'].includes(request.method) : request.method !== 'POST') throw new AdminSessionError(405, 'method_not_allowed');
      if (request.headers['transfer-encoding'] !== undefined || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
        throw new AdminSessionError(413, 'body_not_allowed');
      }
      send(statusRead ? 200 : 202, statusRead ? maintenance.status() : maintenance.refresh());
    } catch (error) {
      const known = error instanceof AdminSessionError || error instanceof IngressError || error instanceof ProviderMaintenanceError;
      send(known ? error.status : 503, { error: { code: known ? error.code : 'provider_unavailable' } }, {
        Connection: 'close', ...(error.status === 405 ? { Allow: path.endsWith('/status') ? 'GET, POST' : 'POST' } : {}),
      });
    }
    return true;
  };
}
