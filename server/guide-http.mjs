// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { GuideReadError } from './guide-reader.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';

const route = '/api/v1/guide';
const adminRoute = '/api/v1/admin/guide';
const browserRoute = '/api/v1/browser/guide';
const browserSessionRoute = '/api/v1/browser/guide-session';
const queryFields = new Set(['fromSec', 'toSec', 'channelIds', 'allChannels', 'cursor', 'ifCacheTag']);
const guideStatus = new Map([['invalid_guide_window', 400], ['guide_access_required', 403], ['guide_cursor_stale', 409],
  ['guide_busy', 503], ['guide_unavailable', 503], ['guide_verification_pending', 503]]);

export function createGuideHandler({ ingress, credentials, readGuide, sessions, administratorAuthorization, browserSessions }) {
  let nextBusyWarning = 0;
  const authorizeAdmin = sessions && createAdminRequestAuthorizer({ ingress, sessions });
  return async function handle(request, response, sealedContext) {
    const path = request.url?.split('?')[0];
    const browser = path === adminRoute && authorizeAdmin;
    const viewer = browserSessions && (path === browserRoute || path === browserSessionRoute);
    if (!viewer && !browser && path !== route) return false;
    function send(status, body, extra) {
      if (response.destroyed) return;
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      const authorization = browser ? authorizeAdmin(request).authorization : undefined;
      const context = !browser && (sealedContext ?? ingress.authorize(request, { browser: Boolean(viewer) }));
      if (request.method !== 'POST') throw new IngressError(405, 'method_not_allowed');
      let actor, token;
      if (viewer) {
        browserSessions.requireTransport(context);
        if (path === browserSessionRoute) {
          const proof = /^Bearer ([^\x00-\x20\x7f]{1,4096})$/i.exec(request.headers.authorization ?? '')?.[1];
          if (!proof) throw new IngressError(401, 'browser_plex_access_required');
          if (Object.keys(await readJsonBody(request)).length) throw new IngressError(400, 'invalid_guide_window');
          send(200, await browserSessions.start(context, proof));
          return true;
        }
        const viewerToken = /^Bearer (nx_viewer_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
        if (!viewerToken) throw new IngressError(401, 'browser_guide_session_required');
        actor = browserSessions.lookup(context, viewerToken);
      } else if (browser) {
        actor = administratorAuthorization.authenticate(authorization);
        if (!actor) throw new AdminSessionError(401, 'admin_authentication_required');
      } else {
        token = /^Bearer (nx_device_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
        if (!token || !credentials.getScopedDevice(token)) throw new IngressError(401, 'device_authentication_required');
      }
      const body = await readJsonBody(request);
      if (Object.keys(body).some(key => !queryFields.has(key))) throw new IngressError(400, 'invalid_guide_window');
      const page = viewer ? await readGuide.forBrowser(actor, body) :
        browser ? await readGuide.forAdministrator(actor, body) : await readGuide(token, body);
      send(200, page);
    } catch (error) {
      if (error instanceof GuideReadError && error.code === 'guide_busy' && performance.now() >= nextBusyWarning) {
        nextBusyWarning = performance.now() + 60_000;
        console.warn('Server Sync: guide_busy (guide scans at capacity)');
      }
      const ingressError = error instanceof IngressError || error instanceof AdminSessionError;
      const status = ingressError ? error.status : error instanceof GuideReadError ? guideStatus.get(error.code) : undefined;
      send(status ?? 503, { error: { code: status ? error.code : 'guide_unavailable' } }, {
        Connection: 'close', ...(status === 429 && error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {}),
        ...(status === 405 ? { Allow: 'POST' } : {}),
        ...(!browser && status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}), ...(error instanceof GuideReadError &&
          error.code === 'guide_busy' ? { 'Retry-After': '1' } : {}),
      });
    }
    return true;
  };
}
