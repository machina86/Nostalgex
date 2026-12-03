// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Mounted only by the explicitly enabled administrator runtime.
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';

const PATH = '/api/v1/admin/session';
const cookieName = (encrypted) => encrypted ? '__Host-nostalgex_admin' : 'nostalgex_admin';
function cookie(value, encrypted, clear = false) {
  return `${cookieName(encrypted)}=${value}; Path=/; HttpOnly; SameSite=Strict${encrypted ? '; Secure' : ''}${clear ? '; Max-Age=0' : ''}`;
}
function sessionCookie(request, encrypted) {
  const header = request.headers.cookie;
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || header.length > 4096) throw new AdminSessionError(400, 'invalid_session_cookie');
  const found = [];
  for (const part of header.split(';')) {
    const position = part.indexOf('=');
    const name = (position < 0 ? part : part.slice(0, position)).trim();
    if (!['nostalgex_admin', '__Host-nostalgex_admin'].includes(name)) continue;
    // An old HTTP cookie can accompany a later HTTPS visit. Never use it as
    // authentication, but allow the user to upgrade and obtain a Secure cookie.
    if (encrypted && name === 'nostalgex_admin') continue;
    if (position < 0) throw new AdminSessionError(400, 'invalid_session_cookie');
    if (name !== cookieName(encrypted)) throw new AdminSessionError(400, 'invalid_session_cookie');
    found.push(part.slice(position + 1).trim());
  }
  if (found.length > 1) throw new AdminSessionError(400, 'invalid_session_cookie');
  return found[0];
}

// Shared bridge for future protected provider routes. Call after exact route
// selection and before reading JSON. Never serialize this return value.
export function createAdminRequestAuthorizer({ ingress, sessions }) {
  return function authorizeRequest(request) {
    const context = ingress.authorize(request, { browser: true });
    if (request.headers.authorization !== undefined) throw new AdminSessionError(400, 'authorization_header_not_allowed');
    const authorization = sessions.createAuthorization({ origin: context.origin, encrypted: context.encrypted,
      sessionToken: sessionCookie(request, context.encrypted), csrfToken: request.headers['x-nostalgex-csrf'] });
    return Object.freeze({ context, authorization });
  };
}

export function createAdminSessionHandler({ ingress, sessions }) {
  if (typeof ingress?.authorize !== 'function' || !sessions
      || !['start', 'authorize', 'logout'].every((key) => typeof sessions[key] === 'function')) throw new Error('Invalid session HTTP adapter');
  return async function handle(request, response) {
    // Let the owning router handle all other endpoints. Never claim pairing.
    const restore = request.url?.split('?')[0] === PATH + '/restore';
    if (!restore && request.url !== PATH && !request.url?.startsWith(PATH + '?')) return false;
    let context;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      context = ingress.authorize(request, { browser: true });
      if (restore ? request.method !== 'POST' : !['GET', 'POST', 'DELETE'].includes(request.method)) {
        throw new AdminSessionError(405, 'method_not_allowed');
      }
      // Root credentials are accepted only in the explicitly typed login body.
      if (request.headers.authorization !== undefined) throw new AdminSessionError(400, 'authorization_header_not_allowed');
      const sessionToken = sessionCookie(request, context.encrypted);
      if (request.method === 'POST' && !restore) {
        const body = await readJsonBody(request);
        if (Object.keys(body).join(',') !== 'administratorSecret' || typeof body.administratorSecret !== 'string'
            || !/^nx_admin_[A-Za-z0-9_-]{43}$/.test(body.administratorSecret)) throw new AdminSessionError(400, 'invalid_login');
        let result;
        try { result = sessions.start({ administratorSecret: body.administratorSecret, origin: context.origin, encrypted: context.encrypted }); }
        finally { delete body.administratorSecret; } // Drop the parsed reference, not a secure-erasure claim.
        const { sessionToken: issuedToken, ...view } = result;
        send(201, view, { 'Set-Cookie': cookie(issuedToken, context.encrypted) });
      } else {
        if (request.headers['transfer-encoding'] !== undefined || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
          throw new AdminSessionError(413, 'body_not_allowed');
        }
        const input = { sessionToken, origin: context.origin, encrypted: context.encrypted, csrfToken: request.headers['x-nostalgex-csrf'] };
        if (request.method === 'GET' || restore) send(200, sessions.authorize(input));
        else {
          sessions.logout(input);
          send(200, { state: 'signed_out' }, { 'Set-Cookie': cookie('', context.encrypted, true) });
        }
      }
    } catch (error) {
      const known = error instanceof AdminSessionError || error instanceof IngressError;
      const status = known ? error.status : 503;
      send(status, { error: { code: known ? error.code : 'admin_sessions_unavailable' } }, {
        Connection: 'close', ...(status === 405 ? { Allow: restore ? 'POST' : 'GET, POST, DELETE' } : {}),
        ...(status === 401 && context ? { 'Set-Cookie': cookie('', context.encrypted, true) } : {}),
      });
    }
    return true;
  };
}
