// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { LineupDraftError } from './lineup-draft.mjs';

const path = '/api/v1/admin/lineup/validate';

export function createLineupDraftHandler({ ingress, sessions, validate }) {
  const authorize = createAdminRequestAuthorizer({ ingress, sessions });
  return async function handle(request, response) {
    if (request.url?.split('?')[0] !== path) return false;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      const { authorization } = authorize(request);
      if (request.method !== 'POST') throw new AdminSessionError(405, 'method_not_allowed');
      const body = await readJsonBody(request);
      if (!sessions.resolveAuthorization(authorization)) throw new AdminSessionError(401, 'admin_authentication_required');
      const { sources, lineup } = validate(body);
      send(200, { state: 'validated', catalogVersion: lineup.catalogVersion,
        sources: sources.length, libraries: sources.reduce((count, source) => count + source.libraryIds.length, 0),
        channels: lineup.channels.length });
    } catch (error) {
      const known = error instanceof AdminSessionError || error instanceof IngressError || error instanceof LineupDraftError;
      send(known ? error.status : 503, { error: { code: known ? error.code : 'lineup_validation_unavailable' } }, {
        Connection: 'close', ...(error.status === 405 ? { Allow: 'POST' } : {}),
      });
    }
    return true;
  };
}
