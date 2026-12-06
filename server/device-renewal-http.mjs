// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { IngressError, readJsonBody } from './ingress.mjs';
import { PlexAccessError } from './plex-access.mjs';

const route = '/api/v1/device/renew';
const authorizationRoute = '/api/v1/device/renew-authorization';
const revokeRoute = '/api/v1/device/revoke-authorization';
const deviceHeader = /^Bearer (nx_device_[A-Za-z0-9_-]{43})$/i;
const proofHeader = /^Bearer (nx_device_[A-Za-z0-9_-]{43})\.([A-Za-z0-9._~+/-]{1,4096}={0,2})$/i;
const errors = new Map([
  ['device_authentication_required', 401], ['device_scope_changed', 409], ['device_renewal_busy', 429],
  ['provider_auth_failed', 403], ['provider_access_denied', 403],
]);

export function createDeviceRenewalHandler({ ingress, credentials, renew, enableAuthorizationRenewal = false }) {
  return async function handle(request, response, sealedContext) {
    const path = request.url?.split('?')[0];
    const authorizationProof = enableAuthorizationRenewal && path === authorizationRoute;
    const revoking = enableAuthorizationRenewal && path === revokeRoute;
    if (path !== route && !authorizationProof && !revoking) return false;
    function send(status, body, headers = {}) {
      if (response.destroyed) return;
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
      response.end(text);
    }
    try {
      const context = sealedContext ?? ingress.authorize(request);
      if (request.method !== 'POST') throw new IngressError(405, 'method_not_allowed');
      if (!context.encrypted && !sealedContext) throw new IngressError(403, 'provider_proof_requires_https');
      if ((authorizationProof || revoking) && (request.headers.cookie !== undefined || request.headers['x-plex-token'] !== undefined)) {
        throw new IngressError(400, 'device_renewal_headers_not_allowed');
      }
      const [, token, headerProof] = (authorizationProof ? proofHeader : deviceHeader).exec(request.headers.authorization ?? '') ?? [];
      if (!token || !credentials.getScopedDevice(token, { forRenewal: true })) {
        throw new IngressError(401, 'device_authentication_required');
      }
      const body = await readJsonBody(request);
      const validBody = authorizationProof || revoking ? Object.keys(body).length === 0 :
        Object.keys(body).join(',') === 'accountToken' && typeof body.accountToken === 'string' &&
        /^[^\x00-\x20\x7f]{1,8192}$/.test(body.accountToken);
      if (!validBody) throw new IngressError(400, 'invalid_device_proof');
      let result;
      if (revoking) {
        if (!await credentials.revokeOwnScopedDevice(token)) throw new IngressError(401, 'device_authentication_required');
        result = { state: 'revoked' };
      } else {
        result = await renew(token, authorizationProof ? headerProof : body.accountToken);
      }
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
