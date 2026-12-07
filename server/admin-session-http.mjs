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

export function createAdminSessionHandler({ ingress, sessions, plexOwner }) {
  if (typeof ingress?.authorize !== 'function' || !sessions
      || !['start', 'authorize', 'logout'].every((key) => typeof sessions[key] === 'function')) throw new Error('Invalid session HTTP adapter');
  let verifyingOwner = 0;
  return async function handle(request, response) {
    // Let the owning router handle all other endpoints. Never claim pairing.
    const path = request.url?.split('?')[0];
    const restore = path === PATH + '/restore';
    const plexOperation = plexOwner && path?.startsWith(PATH + '/plex') ? path.slice((PATH + '/plex').length) : null;
    const plexRoute = ['', '/claim', '/link'].includes(plexOperation);
    if (!restore && !plexRoute && path !== PATH) return false;
    let context;
    function send(status, body, extra = {}) {
      const text = JSON.stringify(body) + '\n';
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
      response.end(text);
    }
    try {
      context = ingress.authorize(request, { browser: true });
      if (restore || plexRoute ? request.method !== 'POST' : !['GET', 'POST', 'DELETE'].includes(request.method)) {
        throw new AdminSessionError(405, 'method_not_allowed');
      }
      const input = { sessionToken: sessionCookie(request, context.encrypted), origin: context.origin, encrypted: context.encrypted,
        csrfToken: request.headers['x-nostalgex-csrf'] };
      const sendSession = ({ sessionToken, ...view }) => send(201, view, { 'Set-Cookie': cookie(sessionToken, context.encrypted) });
      if (plexRoute) {
        if (request.headers['transfer-encoding'] !== undefined || ![undefined, '0'].includes(request.headers['content-length'])) {
          throw new AdminSessionError(413, 'body_not_allowed');
        }
        const { credentials, verify } = plexOwner;
        const state = credentials.plexOwnerState();
        const header = request.headers.authorization;
        if (plexOperation === '' && header === undefined) {
          send(200, { state: state === 'claimable' && !context.browserOnLocalNetwork ? 'lan_required' : state });
          return true;
        }
        if (plexOperation === '/claim' && !context.browserOnLocalNetwork) {
          throw new AdminSessionError(403, 'plex_owner_claim_lan_required');
        }
        const accountToken = /^Bearer ([^\x00-\x20\x7f]{1,8192})$/.exec(header || '')?.[1];
        if (!accountToken) throw new AdminSessionError(403, 'plex_owner_required');
        const expected = plexOperation === '/claim' ? 'claimable' : plexOperation === '/link' ? 'unlinked' : 'linked';
        if (state !== expected) throw new AdminSessionError(409, 'plex_owner_state_changed');
        const authorization = plexOperation === '/link' ? sessions.createAuthorization(input) : null;
        let principal;
        if (verifyingOwner >= 4) throw new AdminSessionError(429, 'too_many_attempts');
        verifyingOwner++;
        try { principal = await verify(accountToken); }
        catch (error) {
          if (error.code === 'provider_auth_failed') throw new AdminSessionError(403, 'plex_owner_required');
          throw new AdminSessionError(503, 'plex_owner_unavailable');
        } finally { verifyingOwner--; }
        if (!principal) throw new AdminSessionError(403, 'plex_owner_required');
        if (plexOperation) {
          try { await credentials.linkPlexOwner(principal, authorization ? () => Boolean(sessions.resolveAuthorization(authorization)) : undefined); }
          catch (error) {
            if (error.code === 'plex_owner_already_set') throw new AdminSessionError(409, 'plex_owner_state_changed');
            if (error.code === 'admin_authorization_changed') throw new AdminSessionError(403, 'csrf_required');
            throw error;
          }
        }
        const administratorId = credentials.plexAdministratorId(principal);
        if (!administratorId) throw new AdminSessionError(403, 'plex_owner_required');
        if (authorization) send(200, { state: 'linked' });
        else {
          let existing;
          if (input.sessionToken) {
            try { existing = sessions.authorize(input); }
            catch (error) { if (error.status !== 401) throw error; }
          }
          if (existing?.administratorId === administratorId) send(200, existing);
          else sendSession(sessions.startForAdministrator({ ...input, administratorId }));
        }
        return true;
      }
      // Root credentials are accepted only in the explicitly typed login body.
      if (request.headers.authorization !== undefined) throw new AdminSessionError(400, 'authorization_header_not_allowed');
      if (request.method === 'POST' && !restore) {
        const body = await readJsonBody(request);
        if (Object.keys(body).join(',') !== 'administratorSecret' || typeof body.administratorSecret !== 'string'
            || !/^nx_admin_[A-Za-z0-9_-]{43}$/.test(body.administratorSecret)) throw new AdminSessionError(400, 'invalid_login');
        let result;
        try { result = sessions.start({ administratorSecret: body.administratorSecret, origin: context.origin, encrypted: context.encrypted }); }
        finally { delete body.administratorSecret; } // Drop the parsed reference, not a secure-erasure claim.
        sendSession(result);
      } else {
        if (request.headers['transfer-encoding'] !== undefined || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
          throw new AdminSessionError(413, 'body_not_allowed');
        }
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
        Connection: 'close', ...(status === 405 ? { Allow: restore || plexRoute ? 'POST' : 'GET, POST, DELETE' } : {}),
        ...(status === 401 && context ? { 'Set-Cookie': cookie('', context.encrypted, true) } : {}),
      });
    }
    return true;
  };
}
