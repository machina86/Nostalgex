#!/usr/bin/env node
// Protected-ingress fixtures and disposable HTTP requests. No live credentials.
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createAttemptLimiter, createIngressPolicy, createLanHttpNetworks, readJsonBody, IngressError } from '../server/ingress.mjs';

let checks = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const fixtureOrigin = 'http://nostalgex.example.test:8080';
const options = { origins: [fixtureOrigin], allowLanHttp: true };
function fixture({ peer = '192.168.1.25', encrypted = false, headers = {}, method = 'POST', url = '/api/v1/admin/login' } = {}) {
  return { socket: { remoteAddress: peer, encrypted }, method, url,
    rawHeaders: Object.entries({ Host: 'nostalgex.example.test:8080', ...headers }).flat() };
}
function authorize(input = {}, config = {}, browser = false) {
  return createIngressPolicy({ ...options, ...config }).authorize(fixture(input), { browser });
}
function denied(fn, status, code) {
  assert.throws(fn, (error) => error instanceof IngressError && error.status === status && error.code === code);
  checks++;
}
async function bodyDenied(fn, status, code) {
  await assert.rejects(fn, (error) => error instanceof IngressError && error.status === status && error.code === code);
  checks++;
}

for (const bad of [undefined, [], ['file:///tmp'], ['https://name/path'], ['http://user:password@name'], ['http://name/'], ['http://name?secret'], ['http://name#fragment']]) {
  assert.throws(() => createIngressPolicy({ origins: bad })); checks++;
}
for (const bad of [['192.168.1.0/24'], ['proxy.example.test'], ['127.0.0.1:8080'], ['fe80::1%eth0']]) {
  assert.throws(() => createIngressPolicy({ ...options, trustedProxyAddresses: bad })); checks++;
}
for (const peer of ['192.168.1.25', '10.20.30.40', '172.20.0.1', '127.0.0.1', 'fd00::1234', '::1', '::ffff:192.168.1.25']) {
  equal(authorize({ peer }).encrypted, false);
}
equal(authorize({ peer: '::ffff:c0a8:119' }).remoteAddress, '192.168.1.25');
for (const peer of ['192.0.2.1', '8.8.8.8', '0.0.0.0', '169.254.1.2', 'fe80::1', '::', 'ff00::1', 'bad', '']) {
  denied(() => authorize({ peer }), 403, 'transport_denied');
}
denied(() => authorize({}, { allowLanHttp: false }), 403, 'transport_denied');
equal(authorize({ peer: '192.0.2.1', encrypted: true, headers: { Host: 'nostalgex.example.test' } },
  { origins: ['https://nostalgex.example.test'], allowLanHttp: false }).encrypted, true);
equal(authorize({ encrypted: true, headers: { Host: '[fd00::1]:443' } }, { origins: ['https://[fd00::1]'] }).origin, 'https://[fd00::1]');
for (const headers of [
  { 'X-Forwarded-For': '192.168.1.25' }, { 'X-Forwarded-Proto': 'https' },
  { Forwarded: 'for=192.168.1.25;proto=https' }, { 'X-Real-IP': '192.168.1.25' }, { 'X-Forwarded-Host': 'nostalgex.example.test:8080' },
]) denied(() => authorize({ headers }), 400, 'invalid_forwarding');
const proxy = { trustedProxyAddresses: ['172.20.0.2'] };
const forwarded = { 'X-Forwarded-For': '10.20.30.40', 'X-Forwarded-Proto': 'http' };
equal(authorize({ peer: '172.20.0.2', headers: forwarded }, proxy).remoteAddress, '10.20.30.40');
equal(authorize({ peer: '::ffff:172.20.0.2', headers: forwarded }, proxy).remoteAddress, '10.20.30.40');
denied(() => authorize({ peer: '172.20.0.3', headers: forwarded }, proxy), 400, 'invalid_forwarding');
denied(() => authorize({ peer: '172.20.0.2' }, proxy), 400, 'invalid_forwarding');
for (const headers of [
  { ...forwarded, 'X-Forwarded-For': '192.0.2.1' },
  { ...forwarded, 'X-Forwarded-For': '192.0.2.1, 10.20.30.40' },
  { ...forwarded, 'X-Forwarded-For': '10.20.30.40:1234' },
  { ...forwarded, 'X-Forwarded-Proto': 'https,http' },
  { ...forwarded, 'X-Forwarded-Host': 'evil.example.test' },
]) denied(() => authorize({ peer: '172.20.0.2', headers }, proxy),
  headers['X-Forwarded-For'] === '192.0.2.1' ? 403 : 400,
  headers['X-Forwarded-For'] === '192.0.2.1' ? 'transport_denied' : 'invalid_forwarding');
equal(authorize({ peer: '172.20.0.2', headers: { ...forwarded, Host: 'nostalgex.example.test', 'X-Forwarded-For': '192.0.2.1', 'X-Forwarded-Proto': 'https' } },
  { ...proxy, allowLanHttp: false, origins: ['https://nostalgex.example.test'] }).encrypted, true);
const socketIngress = createIngressPolicy({ ...options, trustedProxySocket: true,
  origins: [fixtureOrigin, 'https://nostalgex.example.test'] });
function socketFixture(headers) {
  const input = fixture({ headers });
  delete input.socket.remoteAddress;
  return input;
}
const socketRequest = socketFixture(forwarded);
equal(socketIngress.authorize(socketRequest).remoteAddress, '10.20.30.40');
denied(() => socketIngress.authorize(fixture({ headers: forwarded })), 403, 'transport_denied');
denied(() => createIngressPolicy(options).authorize(socketRequest), 403, 'transport_denied');
denied(() => socketIngress.authorize(socketFixture({})), 400, 'invalid_forwarding');
denied(() => socketIngress.authorize(socketFixture({ ...forwarded, Forwarded: 'for=192.0.2.1' })), 400, 'invalid_forwarding');
equal(socketIngress.authorize(socketFixture({ Host: 'nostalgex.example.test',
  'X-Forwarded-For': '192.0.2.1', 'X-Forwarded-Proto': 'https' })).encrypted, true);
assert.throws(() => createIngressPolicy({ ...options, ...proxy, trustedProxySocket: true })); checks++;
for (const Host of ['evil.example.test', 'nostalgex.example.test:9999', 'nostalgex.example.test:8080@evil.example.test', 'nostalgex.example.test:8080/path', 'nostalgex.example.test:8080,evil', '']) {
  denied(() => authorize({ headers: { Host } }), 403, 'host_denied');
}
for (const Origin of ['null', 'https://nostalgex.example.test:8080', 'http://evil.example.test:8080', fixtureOrigin + '/', fixtureOrigin + ' evil', fixtureOrigin + '?credential=fixture']) {
  denied(() => authorize({ headers: { Origin } }), 403, 'origin_denied');
}
equal(authorize({ headers: { Origin: fixtureOrigin, 'Sec-Fetch-Site': 'same-origin' } }, {}, true).origin, fixtureOrigin);
denied(() => authorize({}, {}, true), 403, 'origin_denied');
const browserLocalOrigin = 'http://localhost:8080';
const strictAdmin = { ...proxy, origins: [fixtureOrigin, browserLocalOrigin], allowHttpAdmin: false, browserLocalOrigin };
denied(() => authorize({ headers: { Origin: fixtureOrigin } }, strictAdmin, true), 403, 'admin_https_required');
const localHeaders = { Host: 'localhost:8080', Origin: browserLocalOrigin };
denied(() => authorize({ headers: localHeaders }, strictAdmin, true), 403, 'admin_https_required');
equal(authorize({ peer: '172.20.0.2', headers: { ...localHeaders, ...forwarded, 'X-Forwarded-For': '127.0.0.1' } }, strictAdmin, true).origin, browserLocalOrigin);
equal(authorize({ headers: { Origin: fixtureOrigin } }, strictAdmin).encrypted, false);
equal(authorize({ headers: { Origin: fixtureOrigin } }, { ...strictAdmin, allowHttpAdmin: true }, true).origin, fixtureOrigin);
const lanPolicy = { ...strictAdmin, allowHttpAdmin: true,
  lanHttpNetworks: createLanHttpNetworks('auto,10.20.30.0/24', '192.168.1.20') };
equal(authorize({ headers: { Origin: fixtureOrigin } }, lanPolicy, true).lanBrowserAllowed, true);
equal(authorize({ peer: '172.20.0.2', headers: { ...forwarded, Origin: fixtureOrigin } }, lanPolicy, true).lanBrowserAllowed, true);
denied(() => authorize({ peer: '172.20.0.2', headers: { ...forwarded, 'X-Forwarded-For': '192.168.2.25', Origin: fixtureOrigin } }, lanPolicy, true), 403, 'lan_http_subnet_denied');
denied(() => authorize({ peer: '192.168.2.25', headers: localHeaders }, lanPolicy, true), 403, 'lan_http_subnet_denied');
denied(() => authorize({ headers: { Origin: fixtureOrigin } }, { ...lanPolicy, lanHttpNetworks: createLanHttpNetworks('off') }, true), 403, 'lan_http_subnet_denied');
equal(authorize({ headers: { Origin: fixtureOrigin }, peer: '192.168.2.25' }, lanPolicy).lanBrowserAllowed, undefined);
equal(authorize({ peer: '172.20.0.2', headers: { ...localHeaders, ...forwarded, 'X-Forwarded-For': '127.0.0.1' } }, lanPolicy, true).origin, browserLocalOrigin);
equal(authorize({ peer: '192.0.2.1', encrypted: true, headers: { Host: 'nostalgex.example.test', Origin: 'https://nostalgex.example.test' } },
  { ...lanPolicy, origins: ['https://nostalgex.example.test'] }, true).encrypted, true);
for (const value of ['10.20.30.0/0', '192.168.0.0/15', '172.32.0.0/12', '127.0.0.1/32', '192.0.2.1/32', 'auto,', 'off,auto']) {
  assert.throws(() => createLanHttpNetworks(value, '192.168.1.20')); checks++;
}
for (const site of ['cross-site', 'same-site', 'invalid']) denied(() => authorize({ headers: { 'Sec-Fetch-Site': site } }), 403, 'origin_denied');
const duplicate = fixture(); duplicate.rawHeaders.push('host', 'evil.example.test');
denied(() => createIngressPolicy(options).authorize(duplicate), 400, 'invalid_headers');
for (const header of ['origin', 'x-forwarded-for', 'authorization', 'content-length']) {
  const input = fixture(); input.rawHeaders.push(header, 'one', header, 'two');
  denied(() => createIngressPolicy(options).authorize(input), 400, 'invalid_headers');
}
denied(() => authorize({ headers: { Huge: 'x'.repeat(8192) } }), 431, 'headers_too_large');
for (const url of ['http://nostalgex.example.test/api/v1/admin/login', '//api/v1/admin/login', '/api/v1/admin/../login', '/api/v1/admin%2flogin', '/api/v1/admin/login?secret=fixture', '/api/v1/admin/login#fragment']) {
  denied(() => authorize({ url }), 400, 'invalid_target');
}
denied(() => authorize({ url: '/' + 'a'.repeat(1024) }), 414, 'uri_too_long');
denied(() => authorize({ method: 'TRACE' }), 405, 'method_not_allowed');

let monotonic = 0;
const notices = [];
const limit = createAttemptLimiter({ now: () => monotonic, onLimit: delay => notices.push(delay) });
for (let i = 0; i < 30; i++) limit('::ffff:192.168.1.25');
denied(() => limit('192.168.1.25'), 429, 'too_many_attempts');
monotonic = 57_500;
assert.throws(() => limit('192.168.1.25'), { status: 429, retryAfter: 3 }); checks++;
equal(notices, [60]);
monotonic = 60_000; limit('192.168.1.25'); checks++;
for (let i = 1; i < 30; i++) limit('192.168.1.25');
denied(() => limit('192.168.1.25'), 429, 'too_many_attempts');
equal(notices, [60, 60]);
monotonic = 59_999; denied(() => limit('192.168.1.25'), 503, 'ingress_unavailable');
const globalLimit = createAttemptLimiter();
for (let i = 1; i <= 120; i++) globalLimit(`10.20.30.${i}`);
denied(() => globalLimit('10.20.31.1'), 429, 'too_many_attempts');
const failing = createIngressPolicy(options);
for (let i = 0; i < 30; i++) denied(() => failing.authorize(fixture({ headers: { Host: 'evil.example.test' } })), 403, 'host_denied');
denied(() => failing.authorize(fixture()), 429, 'too_many_attempts');

// Real Node request parsing/streaming, with no production route or credential.
let policy;
const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
  try {
    policy.authorize(req, { browser: true });
    const value = await readJsonBody(req, { timeoutMs: 100 });
    equal(value.safe, true);
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' }); res.end('{"ok":true}');
  } catch (error) {
    res.writeHead(error.status || 500, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ error: { code: error.code || 'internal_error' } }));
  }
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const localOrigin = `http://127.0.0.1:${server.address().port}`;
function ask({ headers = {}, body = '{"safe":true}', chunks = false, stall = false } = {}) {
  policy = createIngressPolicy({ origins: [localOrigin], allowLanHttp: true });
  return new Promise((resolve, reject) => {
    const req = request(localOrigin + '/api/v1/admin/login', { method: 'POST', headers: { Origin: localOrigin, 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
      res.on('end', () => { req.destroy(); resolve({ status: res.statusCode, text }); });
    });
    req.on('error', reject);
    if (stall) { req.flushHeaders(); req.write('{'); }
    else if (chunks) { req.write(body.slice(0, 100)); req.end(body.slice(100)); }
    else req.end(body);
  });
}
try {
  equal((await ask()).status, 200);
  for (const [input, status, code] of [
    [{ headers: { Origin: 'http://evil.example.test' } }, 403, 'origin_denied'],
    [{ headers: { Host: 'evil.example.test' } }, 403, 'host_denied'],
    [{ headers: { 'X-Forwarded-Proto': 'https' } }, 400, 'invalid_forwarding'],
    [{ headers: { 'Content-Type': 'text/plain' } }, 415, 'unsupported_body'],
    [{ headers: { 'Content-Encoding': 'gzip' } }, 415, 'unsupported_body'],
    [{ headers: { 'Content-Length': '16385' }, body: 'x'.repeat(16385) }, 413, 'body_too_large'],
    [{ body: '{"safe":true,"padding":"' + 'x'.repeat(16384) + '"}', chunks: true }, 413, 'body_too_large'],
    [{ body: '[]' }, 400, 'invalid_body'], [{ body: 'null' }, 400, 'invalid_body'],
    [{ body: '{"password":"private-fixture",broken' }, 400, 'invalid_body'],
    [{ body: Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]) }, 400, 'invalid_body'],
    [{ stall: true }, 408, 'body_timeout'],
  ]) {
    const result = await ask(input); equal(result.status, status);
    equal(JSON.parse(result.text), { error: { code } });
  }
  const exact = '{"safe":true,"padding":"' + 'x'.repeat(16384 - 26) + '"}';
  equal(Buffer.byteLength(exact), 16384);
  equal((await ask({ body: exact, chunks: true })).status, 200);
} finally {
  server.close(); server.closeAllConnections(); await once(server, 'close');
}
// Abort/trailer checks with a disposable stream, avoiding Node's own earlier
// parser rejection masking the adapter's defense.
function stream(headers = {}) {
  const req = new PassThrough(); req.rawHeaders = Object.entries({ 'Content-Type': 'application/json', ...headers }).flat();
  req.complete = true; req.rawTrailers = []; return req;
}
let req = stream(); const aborted = readJsonBody(req); req.emit('aborted');
await bodyDenied(() => aborted, 400, 'invalid_body');
req = stream(); req.rawTrailers = ['Authorization', 'fixture']; const trailer = readJsonBody(req); req.end('{"safe":true}');
await bodyDenied(() => trailer, 400, 'invalid_body');
req = stream({ 'Content-Length': '12' }); const short = readJsonBody(req); req.end('{}');
await bodyDenied(() => short, 400, 'invalid_body');
console.log(`server-ingress smoke: ${checks} checks passed (trust, origin, limits, real HTTP bodies; no live auth)`);
