// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Provider-neutral controller: selection/proof validation belongs to its adapter.
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { LineupDraftError } from './lineup-draft.mjs';

const fields = new Map([['start', []], ['resume', []], ['poll', ['requestId']], ['resources', ['requestId']],
  ['libraries', ['allowLanHttp', 'connectionId', 'requestId']], ['complete', ['confirm', 'libraryIds', 'requestId']], ['cancel', ['requestId']]]);
const consentFields = new Map([['start', ['allowLanHttp', 'draftId']], ['resume', []], ['poll', ['requestId']],
  ['verify', ['confirm', 'requestId']], ['cancel', ['requestId']]]);
const errors = new Map([
  ['slow_down', 429], ['signin_rate_limited', 429], ['signin_capacity', 429], ['provider_auth_failed', 409],
  ['provider_access_denied', 409], ['provider_unavailable', 502], ['provider_proof_required', 409],
  ['provider_dns_unavailable', 502], ['provider_tls_hostname_mismatch', 502],
  ['signin_invalidated', 410], ['indexer_setup_invalidated', 410], ['admin_required', 401],
  ['indexer_setup_in_progress', 409], ['signin_in_progress', 409], ['provider_selection_required', 409],
  ['invalid_provider_selection', 400], ['lan_http_confirmation_required', 400], ['provider_authorization_changed', 409],
  ['indexer_setup_already_completed', 409],
  ['lineup_consent_invalidated', 410], ['lineup_consent_in_progress', 409],
]);
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export function createProviderSetupHandler({ ingress, sessions, setup, maintenance, lineupConsent, allowHttpPlex }) {
  const authorize = createAdminRequestAuthorizer({ ingress, sessions });
  return async function handle(request, response) {
    const path = request.url?.split('?')[0];
    const lineup = lineupConsent && path?.startsWith('/api/v1/admin/lineup/consent/');
    const prefix = lineup ? '/api/v1/admin/lineup/consent/' : '/api/v1/admin/provider/setup/';
    const operation = path?.slice(prefix.length), schema = (lineup ? consentFields : fields).get(operation);
    if (!path?.startsWith(prefix) || !schema) return false;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra }); response.end(text);
    }
    try {
      const { authorization } = authorize(request);
      if (request.method !== 'POST') throw new AdminSessionError(405, 'method_not_allowed');
      let body = {};
      if (!schema.length) {
        if (request.headers['transfer-encoding'] !== undefined || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) throw new AdminSessionError(413, 'body_not_allowed');
      } else {
        body = await readJsonBody(request);
        if (Object.keys(body).sort().join(',') !== schema.join(',')
            || (schema.includes('requestId') && !uuid(body.requestId))) throw new AdminSessionError(400, 'invalid_setup_request');
      }
      let result;
      if (lineup) {
        if (operation === 'start') {
          if (!uuid(body.draftId) || typeof body.allowLanHttp !== 'boolean') throw new AdminSessionError(400, 'invalid_setup_request');
          result = await lineupConsent.start(body.draftId, authorization, allowHttpPlex ?? body.allowLanHttp);
        }
        if (operation === 'resume') result = lineupConsent.resume(authorization);
        if (operation === 'poll') result = await lineupConsent.poll(body.requestId, authorization);
        if (operation === 'verify') {
          if (body.confirm !== true) throw new AdminSessionError(400, 'setup_confirmation_required');
          result = await lineupConsent.verify(body.requestId, authorization);
        }
        if (operation === 'cancel') result = lineupConsent.cancel(body.requestId, authorization);
        send(operation === 'start' ? 201 : 200, result);
        return true;
      }
      if (operation === 'start') result = await setup.start(authorization);
      if (operation === 'resume') result = setup.resume(authorization);
      if (operation === 'poll') result = await setup.poll(body.requestId, authorization);
      if (operation === 'resources') result = await setup.resources(body.requestId, authorization);
      if (operation === 'libraries') {
        if (!uuid(body.connectionId) || typeof body.allowLanHttp !== 'boolean') throw new AdminSessionError(400, 'invalid_setup_request');
        result = await setup.libraries(body.requestId, body.connectionId, allowHttpPlex ?? body.allowLanHttp, authorization);
      }
      if (operation === 'complete') {
        if (body.confirm !== true || !Array.isArray(body.libraryIds)) throw new AdminSessionError(400, 'setup_confirmation_required');
        const configured = await setup.complete(body.requestId, authorization, body.libraryIds);
        maintenance.configurationChanged(configured);
        result = { state: configured.state, verifiedUntil: configured.verifiedUntil };
      }
      if (operation === 'cancel') result = await setup.cancel(body.requestId, authorization);
      send(operation === 'start' ? 201 : 200, result);
    } catch (error) {
      const typed = error instanceof AdminSessionError || error instanceof IngressError || error instanceof LineupDraftError;
      const status = typed ? error.status : errors.get(error?.code) || 503;
      const code = typed || errors.has(error?.code) ? error.code : 'provider_setup_unavailable';
      send(status, { error: { code } }, { Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}) });
    }
    return true;
  };
}
