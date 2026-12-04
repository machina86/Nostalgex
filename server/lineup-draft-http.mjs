// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { LineupDraftError } from './lineup-draft.mjs';

const prefix = '/api/v1/admin/lineup/';
const operations = new Set(['validate', 'stage', 'resume', 'cancel']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function summary({ sources, lineup }) {
  return { catalogVersion: lineup.catalogVersion, sources: sources.length,
    libraries: sources.reduce((count, source) => count + source.libraryIds.length, 0), channels: lineup.channels.length };
}

function staged({ draftId, expectedRevision, expiresUtc, draft }) {
  return { state: 'staged', draftId, expectedRevision, expiresAt: expiresUtc, ...summary(draft) };
}

export function createLineupDraftHandler({ ingress, sessions, validate, staging }) {
  const authorize = createAdminRequestAuthorizer({ ingress, sessions });
  return async function handle(request, response) {
    const path = request.url?.split('?')[0];
    const operation = path?.startsWith(prefix) && path.slice(prefix.length);
    if (!operations.has(operation)) return false;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      const { authorization } = authorize(request);
      if (request.method !== 'POST') throw new AdminSessionError(405, 'method_not_allowed');
      const stage = operation === 'stage' ? staging.begin(authorization) : undefined;
      const body = await readJsonBody(request);
      if (!sessions.resolveAuthorization(authorization)) throw new AdminSessionError(401, 'admin_authentication_required');
      if (operation === 'validate') send(200, { state: 'validated', ...summary(validate(body)) });
      else if (operation === 'stage') send(201, staged(stage(body)));
      else {
        if (Object.keys(body).length !== 1 || typeof body.draftId !== 'string' || !uuid.test(body.draftId)) {
          throw new LineupDraftError();
        }
        if (operation === 'resume') send(200, staged(staging.get(authorization, body.draftId)));
        else {
          staging.cancel(authorization, body.draftId);
          send(200, { state: 'cancelled' });
        }
      }
    } catch (error) {
      const known = error instanceof AdminSessionError || error instanceof IngressError || error instanceof LineupDraftError;
      const status = known ? error.status : 503;
      const unavailable = operation === 'validate' ? 'lineup_validation_unavailable' : 'lineup_staging_unavailable';
      send(status, { error: { code: known ? error.code : unavailable } }, {
        Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}),
      });
    }
    return true;
  };
}
