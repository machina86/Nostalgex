// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { IngressError, readJsonBody } from './ingress.mjs';
import { PlexAccessError } from './plex-access.mjs';

const route = '/api/v1/device/renew';
const errors = new Map([
  ['device_authentication_required', 401], ['device_scope_changed', 409], ['device_renewal_busy', 429],
  ['provider_auth_failed', 403], ['provider_access_denied', 403],
]);

export function createDeviceRenewalHandler({ ingress, credentials, renew }) {
  return async function handle(request, response) {
    if (request.url?.split('?')[0] !== route) return false;
    function send(status, body, headers = {}) {
      if (response.destroyed) return;
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
      response.end(text);
    }
    try {
      const context = ingress.authorize(request);
      if (request.method !== 'POST') throw new IngressError(405, 'method_not_allowed');
      if (!context.encrypted) throw new IngressError(403, 'provider_proof_requires_https');
      const token = /^Bearer (nx_device_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!token || !credentials.getScopedDevice(token, { forRenewal: true })) {
        throw new IngressError(401, 'device_authentication_required');
      }
      const body = await readJsonBody(request);
      if (Object.keys(body).join(',') !== 'accountToken' || typeof body.accountToken !== 'string' ||
          !/^[^\x00-\x20\x7f]{1,8192}$/.test(body.accountToken)) throw new IngressError(400, 'invalid_device_proof');
      const result = await renew(token, body.accountToken);
      send(200, result);
    } catch (error) {
      const status = error instanceof IngressError ? error.status : error instanceof PlexAccessError ? errors.get(error.code) : undefined;
      send(status ?? 503, { error: { code: status ? error.code : 'device_renewal_unavailable' } }, {
        Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}),
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
        ...(status === 429 ? { 'Retry-After': '5' } : {}),
      });
    }
    return true;
  };
}
