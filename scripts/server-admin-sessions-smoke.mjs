#!/usr/bin/env node
// Provider-neutral sessions with a real disposable credential store and HTTP.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createAdminSessions, AdminSessionError } from '../server/admin-sessions.mjs';
import { createAdminSessionHandler } from '../server/admin-session-http.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';

let checks = 0, credentials, server;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const denied = (fn, status, code) => {
  assert.throws(fn, (e) => e instanceof AdminSessionError && e.status === status && e.code === code); checks++;
};
const temporary = await mkdtemp(join(tmpdir(), 'nx-admin-sessions-'));
const initialUtc = 1800000000000;
let utc = initialUtc, mono = 0;
const clock = { now: () => utc, monotonicNow: () => mono };
const context = { origin: 'http://nostalgex.example.test:8080', encrypted: false };
const input = (session, extra = {}) => ({ ...context, sessionToken: session.sessionToken, csrfToken: session.csrfToken, ...extra });
try {
  const dataDirectory = join(temporary, 'data'), tokenFile = join(temporary, 'admin.key');
  await bootstrapAdministrator({ dataDirectory, tokenFile, now: () => Math.floor(utc / 1000) });
  let rootSecret = (await readFile(tokenFile, 'utf8')).trim();
  credentials = await openCredentialStore({ dataDirectory, now: () => Math.floor(utc / 1000) });
  const originalDisk = await readFile(join(dataDirectory, 'credentials.json'), 'utf8');
  let sessions = createAdminSessions({ credentials, ...clock });
  const login = (extra = {}) => sessions.start({ administratorSecret: rootSecret, ...context, ...extra });
  denied(() => login({ administratorSecret: 'invalid' }), 401, 'admin_authentication_required');
  denied(() => login({ origin: 'https://nostalgex.example.test:8080' }), 403, 'admin_context_required');
  const first = login(), second = login();
  equal(Object.keys(first).sort(), ['administratorId', 'csrfToken', 'expiresAt', 'role', 'sessionToken']);
  equal(first.role, 'admin'); equal(first.expiresAt, initialUtc / 1000 + 900);
  equal(first.sessionToken === second.sessionToken, false); equal(first.csrfToken === second.csrfToken, false);
  const view = sessions.authorize(input(first));
  equal(view.csrfToken, first.csrfToken); equal(view.sessionToken, undefined);
  equal(Object.isFrozen(view), true);
  equal(await readFile(join(dataDirectory, 'credentials.json'), 'utf8'), originalDisk);
  for (const sessionToken of [rootSecret, undefined, 'invalid', first.sessionToken + 'x']) {
    denied(() => sessions.authorize(input(first, { sessionToken })), 401, 'admin_authentication_required');
  }
  for (const change of [{ origin: 'http://evil.example.test:8080' }, { origin: 'http://nostalgex.example.test:8081' }, { origin: 'https://nostalgex.example.test:8080', encrypted: true }]) {
    denied(() => sessions.authorize(input(first, change)), 401, 'admin_authentication_required');
  }
  for (const csrfToken of [undefined, 'invalid', second.csrfToken, first.csrfToken + 'x']) {
    denied(() => sessions.authorize(input(first, { csrfToken }), { mutation: true }), 403, 'csrf_required');
    denied(() => sessions.logout(input(first, { csrfToken })), 403, 'csrf_required');
  }
  equal(sessions.authorize(input(first), { mutation: true }).administratorId, first.administratorId);
  sessions.logout(input(first)); denied(() => sessions.authorize(input(first)), 401, 'admin_authentication_required');
  equal(sessions.authorize(input(second)).role, 'admin');
  const device = await credentials.issueVerifiedDevice({ deviceCode: randomBytes(32).toString('base64url'), pairingExpiresAt: utc / 1000 + 300,
    label: 'Fixture', grant: { providerKind: 'emby', providerServerId: 'fixture-server', principalId: 'fixture-user', libraryIds: ['films'] }, grantValidUntil: utc / 1000 + 300 });
  denied(() => login({ administratorSecret: device.token }), 401, 'admin_authentication_required');
  const rotated = join(temporary, 'rotated.key');
  await credentials.rotateAdministrator(rootSecret, rotated);
  denied(() => sessions.authorize(input(second)), 401, 'admin_authentication_required');
  denied(() => login(), 401, 'admin_authentication_required');
  rootSecret = (await readFile(rotated, 'utf8')).trim();
  equal(login().role, 'admin');
  sessions.close(); denied(() => login(), 503, 'admin_sessions_unavailable');

  // Absolute/idle expiry use both clocks. Repeated activity never renews the
  // original fifteen-minute lifetime, and failed CSRF never renews idle time.
  function fresh() { utc = initialUtc; mono = 0; sessions = createAdminSessions({ credentials, ...clock }); }
  fresh(); const active = login();
  for (let i = 0; i < 4; i++) { utc += 240_000; mono += 240_000; if (i < 3) equal(sessions.authorize(input(active)).expiresAt, active.expiresAt); }
  denied(() => sessions.authorize(input(active)), 401, 'admin_authentication_required'); sessions.close();
  for (const advance of ['utc', 'mono', 'both']) {
    fresh(); const idle = login();
    if (advance !== 'mono') utc += 300_000;
    if (advance !== 'utc') mono += 300_000;
    denied(() => sessions.authorize(input(idle)), 401, 'admin_authentication_required'); sessions.close();
  }
  fresh(); const idle = login(); utc += 299_000; mono += 299_000;
  denied(() => sessions.authorize(input(idle, { csrfToken: 'invalid' }), { mutation: true }), 403, 'csrf_required');
  utc += 1000; mono += 1000; denied(() => sessions.authorize(input(idle)), 401, 'admin_authentication_required'); sessions.close();
  for (const brokenClock of ['utc', 'mono', 'nan', 'infinity']) {
    fresh(); login();
    if (brokenClock === 'utc') utc--;
    if (brokenClock === 'mono') mono--;
    if (brokenClock === 'nan') utc = NaN;
    if (brokenClock === 'infinity') mono = Infinity;
    denied(() => login(), 503, 'admin_sessions_unavailable'); utc = initialUtc; mono = 0;
    denied(() => login(), 503, 'admin_sessions_unavailable'); sessions.close();
  }
  fresh(); const full = Array.from({ length: 32 }, () => login());
  denied(() => login(), 503, 'admin_session_capacity');
  denied(() => login({ administratorSecret: 'invalid' }), 401, 'admin_authentication_required');
  sessions.logout(input(full[0])); equal(login().role, 'admin');
  utc += 300_000; mono += 300_000; equal(login().role, 'admin'); sessions.close();

  // Real HTTP adapter: bootstrap proof stays in the login body only, the
  // session secret stays in Set-Cookie, and CSRF is separate JSON/header state.
  fresh(); let handler;
  server = createServer(async (req, res) => {
    if (!await handler(req, res)) { res.writeHead(404); res.end(); }
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let rateTime = 0, requests = 0;
  const ingress = createIngressPolicy({ origins: [base], allowLanHttp: true, now: () => rateTime });
  handler = createAdminSessionHandler({ ingress, sessions });
  async function ask({ path = '/api/v1/admin/session', method = 'GET', headers = {}, body } = {}) {
    if (++requests % 20 === 0) rateTime += 60_000;
    return new Promise((resolve, reject) => {
      const req = request(base + path, { method, agent: false, headers: { Origin: base, ...headers } }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject); req.end(body);
    });
  }
  let body = JSON.stringify({ administratorSecret: rootSecret });
  const loggedIn = await ask({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  equal(loggedIn.status, 201);
  equal(loggedIn.headers['cache-control'], 'no-store'); equal(loggedIn.headers['access-control-allow-origin'], undefined);
  const setCookie = loggedIn.headers['set-cookie'][0], cookie = setCookie.split(';')[0];
  equal(/^nostalgex_admin=nx_session_[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict$/.test(setCookie), true);
  equal(loggedIn.text.includes(rootSecret), false); equal(loggedIn.text.includes(cookie.split('=')[1]), false);
  const self = await ask({ headers: { Cookie: cookie } });
  equal(self.status, 200); equal(self.body.csrfToken, loggedIn.body.csrfToken);
  const restored = await ask({ path: '/api/v1/admin/session/restore', method: 'POST', headers: { Cookie: cookie } });
  equal(restored.status, 200); equal(restored.body.csrfToken, loggedIn.body.csrfToken);
  const headers = { Cookie: cookie, 'X-Nostalgex-CSRF': loggedIn.body.csrfToken };
  for (const [input, status, code] of [
    [{}, 401, 'admin_authentication_required'],
    [{ path: '/api/v1/admin/session/restore', method: 'POST' }, 401, 'admin_authentication_required'],
    [{ path: '/api/v1/admin/session/restore', method: 'POST', headers: { Cookie: cookie, Origin: '' } }, 403, 'origin_denied'],
    [{ path: '/api/v1/admin/session/restore', method: 'GET', headers: { Cookie: cookie } }, 405, 'method_not_allowed'],
    [{ path: '/api/v1/admin/session/restore?fixture=query', method: 'POST', headers: { Cookie: cookie } }, 400, 'invalid_target'],
    [{ path: '/api/v1/admin/session/restore', method: 'POST', headers: { Cookie: cookie, 'Content-Length': '2' }, body: '{}' }, 413, 'body_not_allowed'],
    [{ headers: { Cookie: 'nostalgex_admin=' + rootSecret } }, 401, 'admin_authentication_required'],
    [{ headers: { Cookie: cookie, Origin: '' } }, 403, 'origin_denied'],
    [{ headers: { Cookie: cookie, Origin: 'http://evil.example.test' } }, 403, 'origin_denied'],
    [{ headers: { Cookie: cookie, Host: 'evil.example.test' } }, 403, 'host_denied'],
    [{ headers: { Cookie: cookie, 'X-Forwarded-Proto': 'https' } }, 400, 'invalid_forwarding'],
    [{ headers: { Cookie: cookie + '; ' + cookie } }, 400, 'invalid_session_cookie'],
    [{ headers: { Cookie: 'nostalgex_admin' } }, 400, 'invalid_session_cookie'],
    [{ headers: { Cookie: cookie + '; __Host-nostalgex_admin=fixture' } }, 400, 'invalid_session_cookie'],
    [{ headers: { Authorization: 'Bearer ' + rootSecret } }, 400, 'authorization_header_not_allowed'],
    [{ method: 'DELETE', headers: { Cookie: cookie } }, 403, 'csrf_required'],
    [{ method: 'DELETE', headers: { ...headers, 'X-Nostalgex-CSRF': 'invalid' } }, 403, 'csrf_required'],
    [{ method: 'PUT', headers }, 405, 'method_not_allowed'],
    [{ path: '/api/v1/admin/session?credential=fixture', headers }, 400, 'invalid_target'],
    [{ method: 'GET', headers: { ...headers, 'Content-Length': '2' }, body: '{}' }, 413, 'body_not_allowed'],
    [{ method: 'POST', headers: { 'Content-Type': 'text/plain' }, body }, 415, 'unsupported_body'],
    [{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body.slice(0, -1) + ',"role":"admin"}' }, 400, 'invalid_login'],
    [{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"administratorSecret":"invalid"}' }, 400, 'invalid_login'],
    [{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ administratorSecret: 'nx_admin_' + 'a'.repeat(43) }) }, 401, 'admin_authentication_required'],
  ]) {
    const result = await ask(input); equal(result.status, status); equal(result.body, { error: { code } });
    equal(result.headers.connection, 'close'); equal(result.headers['cache-control'], 'no-store');
    equal(result.text.includes(rootSecret), false); equal(result.text.includes(cookie.split('=')[1]), false);
  }
  equal((await ask({ headers: { Cookie: cookie } })).status, 200); // CSRF failures did not destroy the session.
  const logout = await ask({ method: 'DELETE', headers });
  equal(logout.status, 200); equal(logout.body, { state: 'signed_out' });
  equal(logout.headers['set-cookie'][0].endsWith('; Max-Age=0'), true);
  equal((await ask({ headers: { Cookie: cookie } })).status, 401);
  equal((await ask({ path: '/api/v1/admin/other' })).status, 404);

  const beforeRotation = await ask({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  equal(beforeRotation.status, 201);
  const oldCookie = beforeRotation.headers['set-cookie'][0].split(';')[0];
  const arrived = once(server, 'request');
  let slowRequest;
  const slowReply = new Promise((resolve, reject) => {
    slowRequest = request(base + '/api/v1/admin/session', { method: 'POST', agent: false,
      headers: { Origin: base, 'Content-Type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    slowRequest.on('error', reject); slowRequest.write(body.slice(0, 15));
  });
  await arrived;
  const httpRotated = join(temporary, 'http-rotated.key');
  await credentials.rotateAdministrator(rootSecret, httpRotated);
  slowRequest.end(body.slice(15));
  equal(await slowReply, 401); // Authentication is checked after the awaited body.
  equal((await ask({ headers: { Cookie: oldCookie } })).status, 401);
  rootSecret = (await readFile(httpRotated, 'utf8')).trim();
  body = JSON.stringify({ administratorSecret: rootSecret });

  // Test the HTTPS cookie contract behind an explicitly trusted TLS hop.
  const secureBase = base.replace('http:', 'https:');
  sessions.close(); sessions = createAdminSessions({ credentials, ...clock });
  handler = createAdminSessionHandler({ sessions, ingress: createIngressPolicy({ origins: [secureBase], trustedProxyAddresses: ['127.0.0.1'] }) });
  const secureHeaders = { Origin: secureBase, 'X-Forwarded-For': '192.0.2.1', 'X-Forwarded-Proto': 'https' };
  const secureLogin = await ask({ method: 'POST', headers: { ...secureHeaders, 'Content-Type': 'application/json' }, body });
  equal(secureLogin.status, 201);
  equal(/^__Host-nostalgex_admin=nx_session_[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Secure$/.test(secureLogin.headers['set-cookie'][0]), true);
  const secureCookie = secureLogin.headers['set-cookie'][0].split(';')[0];
  equal((await ask({ headers: { ...secureHeaders, Cookie: secureCookie } })).status, 200);
  equal((await ask({ headers: { ...secureHeaders, Cookie: cookie } })).status, 401);
  equal((await ask({ headers: { ...secureHeaders, Cookie: cookie + '; ' + secureCookie } })).status, 200);
  sessions.close(); sessions = createAdminSessions({ credentials, ...clock });
  handler = createAdminSessionHandler({ sessions, ingress: createIngressPolicy({ origins: [secureBase], trustedProxyAddresses: ['127.0.0.1'] }) });
  equal((await ask({ headers: { ...secureHeaders, Cookie: secureCookie } })).status, 401); // Process/session restart loses sessions.
  const newSession = sessions.start({ administratorSecret: rootSecret, origin: secureBase, encrypted: true });
  await credentials.close();
  denied(() => sessions.authorize({ ...newSession, sessionToken: newSession.sessionToken, origin: secureBase, encrypted: true }), 503, 'admin_sessions_unavailable');
  sessions.close();
  console.log(`server-admin-sessions smoke: ${checks} checks passed (provider-neutral, real store/HTTP, rotation, CSRF, expiry; TLS context fixture)`);
} finally {
  if (server) { server.close(); server.closeAllConnections(); await once(server, 'close'); }
  await credentials?.close(); await rm(temporary, { recursive: true, force: true });
}
