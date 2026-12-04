// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { GuideReadError } from './guide-reader.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';

const route = '/api/v1/guide';
const queryFields = new Set(['fromSec', 'toSec', 'channelIds', 'cursor']);
const guideStatus = new Map([['invalid_guide_window', 400], ['guide_access_required', 403], ['guide_cursor_stale', 409],
  ['guide_busy', 503], ['guide_unavailable', 503]]);

export function createGuideHandler({ ingress, credentials, readGuide }) {
  return async function handle(request, response) {
    if (request.url?.split('?')[0] !== route) return false;
    function send(status, body, extra) {
      if (response.destroyed) return;
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      ingress.authorize(request);
      if (request.method !== 'POST') throw new IngressError(405, 'method_not_allowed');
      const token = /^Bearer (nx_device_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      if (!token || !credentials.getScopedDevice(token)) throw new IngressError(401, 'device_authentication_required');
      const body = await readJsonBody(request);
      if (Object.keys(body).some(key => !queryFields.has(key))) throw new IngressError(400, 'invalid_guide_window');
      send(200, await readGuide(token, body));
    } catch (error) {
      const ingressError = error instanceof IngressError;
      const status = ingressError ? error.status : error instanceof GuideReadError ? guideStatus.get(error.code) : undefined;
      send(status ?? 503, { error: { code: status ? error.code : 'guide_unavailable' } }, {
        Connection: 'close', ...(status === 405 ? { Allow: 'POST' } : {}),
        ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}), ...(error instanceof GuideReadError &&
          error.code === 'guide_busy' ? { 'Retry-After': '1' } : {}),
      });
    }
    return true;
  };
}
