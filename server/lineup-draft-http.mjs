// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { LineupDraftError } from './lineup-draft.mjs';
import { ProviderMaintenanceError } from './provider-maintenance.mjs';

const prefix = '/api/v1/admin/lineup/';
const browserPrefix = '/api/v1/browser/lineup/';
const operations = new Set(['validate', 'stage', 'resume', 'cancel', 'current', 'editor', 'publish', 'update', 'revalidate', 'disable', 'index-status', 'schedule-status']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const proofErrors = new Map([['admin_required', 401], ['lineup_consent_invalidated', 410], ['provider_proof_required', 409]]);

function summary({ sources, lineup }) {
  return { catalogVersion: lineup.catalogVersion, sources: sources.length,
    libraries: sources.reduce((count, source) => count + source.libraryIds.length, 0), channels: lineup.channels.length };
}

function staged({ draftId, expectedRevision, expiresUtc, draft }) {
  return { state: 'staged', draftId, expectedRevision, expiresAt: expiresUtc, ...summary(draft) };
}

export function createLineupDraftHandler({ ingress, sessions, validate, staging, canonical, lineupConsent, maintenance, libraryIndex, channelSchedule, browserSessions, rokuHttpOrigin }) {
  const authorize = createAdminRequestAuthorizer({ ingress, sessions });
  return async function handle(request, response) {
    const path = request.url?.split('?')[0];
    const browser = Boolean(browserSessions && path?.startsWith(browserPrefix));
    const base = browser ? browserPrefix : prefix;
    const operation = path?.startsWith(base) && path.slice(base.length);
    if (browser ? operation !== 'editor' && operation !== 'update' : !operations.has(operation)) return false;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      let authorization, editor;
      if (browser) {
        const context = ingress.authorize(request, { browser: true });
        browserSessions.requireTransport(context);
        const token = /^Bearer (nx_editor_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
        if (!token) throw new IngressError(401, 'browser_guide_session_required');
        editor = browserSessions.lookup(context, token, 'editor');
      } else ({ authorization } = authorize(request));
      function requireAuthorization() {
        if (!browser) {
          if (!sessions.resolveAuthorization(authorization)) throw new LineupDraftError('admin_authentication_required', 401);
          return;
        }
        if (!editor.isCurrent()) throw new LineupDraftError('browser_guide_session_required', 401);
        const status = canonical.status();
        if (status.scopeEpoch !== editor.scopeEpoch || status.state !== 'published') {
          throw new LineupDraftError('browser_lineup_access_required', 403);
        }
        if (!canonical.isVerifiedPublisher(editor.scopeEpoch, editor.principal)) {
          throw new LineupDraftError('browser_lineup_verification_required', 503);
        }
      }
      if (request.method !== 'POST') throw new AdminSessionError(405, 'method_not_allowed');
      if (['current', 'editor', 'revalidate', 'index-status', 'schedule-status'].includes(operation)) {
        if (request.headers['transfer-encoding'] !== undefined ||
            (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
          throw new AdminSessionError(413, 'body_not_allowed');
        }
        if (operation === 'editor') {
          requireAuthorization();
          send(200, canonical.editor());
        }
        else if (operation === 'revalidate') send(202, maintenance.refresh());
        else if (operation === 'index-status') send(200, libraryIndex.status());
        else if (operation === 'schedule-status') send(200, channelSchedule.status());
        else {
          const status = canonical.status();
          if (status.state === 'published') {
            status.verificationState = maintenance.status().state;
            if (rokuHttpOrigin) status.rokuHttpOrigin = rokuHttpOrigin;
          }
          send(200, status);
        }
        return true;
      }
      const stage = operation === 'stage' ? staging.begin(authorization) : undefined;
      const body = await readJsonBody(request);
      requireAuthorization();
      if (operation === 'validate') send(200, { state: 'validated', ...summary(validate(body)) });
      else if (operation === 'stage') send(201, staged(stage(body)));
      else if (operation === 'publish') {
        if (Object.keys(body).length !== 2 || typeof body.requestId !== 'string' || !uuid.test(body.requestId) || body.confirm !== true) {
          throw new LineupDraftError('invalid_lineup_publication');
        }
        const published = await canonical.publish(() => lineupConsent.getVerified(body.requestId, authorization));
        lineupConsent.markPublished(body.requestId, authorization);
        maintenance.configurationInvalidated();
        send(200, published);
      } else if (operation === 'update') {
        const { configRevision, scopeEpoch, draft } = body;
        if (Object.keys(body).length !== 3 || !Object.hasOwn(body, 'draft') ||
            typeof configRevision !== 'string' || !uuid.test(configRevision) ||
            typeof scopeEpoch !== 'string' || !uuid.test(scopeEpoch)) throw new LineupDraftError();
        const updated = await canonical.updateLineup({ configRevision, scopeEpoch }, draft, requireAuthorization);
        if (updated.configRevision !== configRevision) maintenance.configurationInvalidated();
        send(200, updated);
      } else if (operation === 'disable') {
        if (Object.keys(body).length !== 3 || body.confirm !== true || typeof body.configRevision !== 'string' ||
            !uuid.test(body.configRevision) || typeof body.scopeEpoch !== 'string' || !uuid.test(body.scopeEpoch)) {
          throw new LineupDraftError('invalid_lineup_disablement');
        }
        const result = await canonical.disable({ configRevision: body.configRevision, scopeEpoch: body.scopeEpoch }, () => {
          if (!sessions.resolveAuthorization(authorization)) throw new LineupDraftError('admin_authentication_required', 401);
        });
        maintenance.configurationInvalidated();
        send(200, result);
      }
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
      const known = error instanceof AdminSessionError || error instanceof IngressError || error instanceof LineupDraftError ||
        error instanceof ProviderMaintenanceError;
      const providerStatus = operation === 'publish' ? proofErrors.get(error?.code) : undefined;
      const status = known ? error.status : providerStatus ?? 503;
      const unavailable = operation === 'validate' ? 'lineup_validation_unavailable' : 'lineup_staging_unavailable';
      send(status, { error: { code: known || providerStatus ? error.code : unavailable } }, {
        Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}),
      });
    }
    return true;
  };
}
