// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { isProviderId } from './access-policy.mjs';
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { PairingError } from './pairing.mjs';

const devicePrefix = '/api/v1/pairing/';
const adminPrefix = '/api/v1/admin/pairing/';
const deviceCode = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const userCode = value => typeof value === 'string' && /^[2-9A-HJ-NP-Z]{4}-?[2-9A-HJ-NP-Z]{4}$/i.test(value);
const accountToken = value => typeof value === 'string' && /^[^\x00-\x20\x7f]{1,8192}$/.test(value);
const proofHeader = /^Bearer (?<deviceCode>[A-Za-z0-9_-]{43})\.(?<accountToken>[A-Za-z0-9._~+/-]{1,4096}={0,2})$/i;
const deviceCodeHeader = /^Bearer (?<deviceCode>[A-Za-z0-9_-]{43})$/i;
const errors = new Map([
  ['invalid_label', 400], ['invalid_device_code', 404], ['invalid_user_code', 404], ['access_denied', 403],
  ['admin_required', 401], ['authorization_changed', 409], ['authorization_pending', 409],
  ['already_decided', 409], ['approval_in_progress', 409], ['issuance_in_progress', 409], ['issuance_already_completed', 409],
  ['pairing_cancelled', 409], ['pairing_expired', 410], ['provider_access_unverified', 403],
  ['pairing_capacity', 429], ['slow_down', 429], ['pairing_unavailable', 503],
]);

export function createPairingHandler({ ingress, sessions, pairing, credentials, enableAuthorizationPairing = false }) {
  const authorizeAdmin = createAdminRequestAuthorizer({ ingress, sessions });
  const deviceRoutes = {
    requests: [{ label: value => typeof value === 'string', providerServerId: isProviderId }, 201, body => pairing.begin(body)],
    proof: [{ deviceCode, accountToken }, 200, body => pairing.proveDevice(body.deviceCode, { accountToken: body.accountToken })],
    poll: [{ deviceCode }, 200, body => pairing.poll(body.deviceCode)],
    cancel: [{ deviceCode }, 200, body => pairing.cancel(body.deviceCode)],
    token: [{ deviceCode }, 201, body => pairing.issue(body.deviceCode)],
    recover: [{ deviceCode }, 200, async body => {
      if (!await credentials.recoverScopedPairing(body.deviceCode)) throw new PairingError('invalid_device_code');
      return { state: 'recovered' };
    }],
  };
  if (enableAuthorizationPairing) {
    deviceRoutes['proof-authorization'] = [{}, 200, (_body, _authorization, proof) =>
      pairing.proveDevice(proof.deviceCode, { accountToken: proof.accountToken }), proofHeader];
    for (const operation of ['poll', 'cancel', 'recover']) {
      const [, success, run] = deviceRoutes[operation];
      deviceRoutes[operation + '-authorization'] = [{}, success, (_body, _authorization, proof) =>
        run({ deviceCode: proof.deviceCode }), deviceCodeHeader];
    }
    deviceRoutes['token-authorization'] = [{}, 201, (_body, _authorization, proof) =>
      pairing.issue(proof.deviceCode, { expiresIn: 150 }), deviceCodeHeader];
    deviceRoutes['token-managed-authorization'] = [{}, 201, (_body, _authorization, proof) =>
      pairing.issue(proof.deviceCode), deviceCodeHeader];
  }
  const adminRoutes = {
    review: [{ userCode }, 200, (body, authorization) => pairing.review(body.userCode, authorization)],
    approve: [{ userCode }, 200, (body, authorization) => pairing.approve(body.userCode, authorization)],
    deny: [{ userCode }, 200, (body, authorization) => pairing.deny(body.userCode, authorization)],
  };
  return async function handle(request, response, sealedContext) {
    const path = request.url?.split('?')[0];
    const browser = path?.startsWith(adminPrefix);
    const routes = browser ? adminRoutes : deviceRoutes;
    const prefix = browser ? adminPrefix : devicePrefix;
    const operation = path?.startsWith(prefix) && path.slice(prefix.length);
    if (!operation || !Object.hasOwn(routes, operation)) return false;
    const [fields, success, run, credentialHeader] = routes[operation];
    function send(status, body, extra = {}) {
      if (response.destroyed) return;
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      const { context, authorization } = browser ? authorizeAdmin(request) : { context: sealedContext ?? ingress.authorize(request) };
      if (request.method !== 'POST') throw new IngressError(405, 'method_not_allowed');
      // Browser decisions carry a human code and use the existing opt-in
      // administrator session. Device proof and bearer delivery require TLS.
      if (!browser && !context.encrypted && !sealedContext) throw new IngressError(403, 'pairing_requires_https');
      if (!browser && (request.headers.cookie !== undefined ||
          (!credentialHeader && request.headers.authorization !== undefined) ||
          (credentialHeader && request.headers['x-plex-token'] !== undefined))) {
        throw new IngressError(400, 'pairing_headers_not_allowed');
      }
      const proof = credentialHeader?.exec(request.headers.authorization || '')?.groups;
      if (credentialHeader && !proof) throw new IngressError(401, 'pairing_proof_required');
      const body = await readJsonBody(request);
      if (Object.keys(body).length !== Object.keys(fields).length ||
          !Object.entries(fields).every(([key, validate]) => Object.hasOwn(body, key) && validate(body[key]))) {
        throw new IngressError(400, 'invalid_pairing_request');
      }
      send(success, await run(body, authorization, proof));
    } catch (error) {
      const status = error instanceof IngressError || error instanceof AdminSessionError ? error.status :
        error instanceof PairingError ? errors.get(error.code) : undefined;
      send(status ?? 503, { error: { code: status ? error.code : 'pairing_unavailable' } }, {
        Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}),
        ...(status === 429 ? { 'Retry-After': String(error.retryAfter ?? 30) } : {}),
      });
    }
    return true;
  };
}
