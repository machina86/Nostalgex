// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { createAdminRequestAuthorizer } from './admin-session-http.mjs';
import { AdminSessionError } from './admin-sessions.mjs';
import { IngressError, readJsonBody } from './ingress.mjs';

const header = Buffer.from('{"alg":"dir","enc":"A128CBC-HS256"}').toString('base64url');
const hex32 = /^[0-9a-f]{32}$/;
const inviteLifetimeMs = 300000;
const ticketPattern = /^[A-Za-z0-9_-]{100,1024}$/;
const hash = text => createHash('sha256').update(text).digest();
const invitationId = secret => hash('nostalgex-http-id:' + secret).toString('hex').slice(0, 32);
const invitationKey = secret => hash('nostalgex-http-key:' + secret);
const pairingRoutes = new Set(['requests', 'proof-authorization', 'poll-authorization', 'cancel-authorization',
  'token-managed-authorization', 'recover-authorization'].map(route => '/api/v1/pairing/' + route));
const deviceRoutes = new Set(['/api/v1/device/renew-authorization', '/api/v1/device/revoke-authorization', '/api/v1/guide']);
const fail = (status, code) => { throw new IngressError(status, code); };

function authenticationTag(key, iv, ciphertext) {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(header.length * 8));
  return createHmac('sha256', key.subarray(0, 16)).update(header).update(iv).update(ciphertext).update(length).digest().subarray(0, 16);
}

export function sealRokuMessage(key, value, iv = randomBytes(16)) {
  const cipher = createCipheriv('aes-128-cbc', key.subarray(16), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [header, '', iv.toString('base64url'), ciphertext.toString('base64url'),
    authenticationTag(key, iv, ciphertext).toString('base64url')].join('.');
}

export function openRokuMessage(key, message) {
  if (typeof message !== 'string' || message.length > 262144 || !/^[A-Za-z0-9_.-]+$/.test(message)) throw new Error('Invalid encrypted message');
  const parts = message.split('.');
  const [protectedHeader, encryptedKey, encodedIv, encodedCiphertext, encodedTag] = parts;
  if (parts.length !== 5 || protectedHeader !== header || encryptedKey !== '') throw new Error('Invalid encrypted message');
  const iv = Buffer.from(encodedIv, 'base64url'), ciphertext = Buffer.from(encodedCiphertext, 'base64url');
  const tag = Buffer.from(encodedTag, 'base64url');
  if (iv.length !== 16 || !ciphertext.length || tag.length !== 16 ||
      !timingSafeEqual(tag, authenticationTag(key, iv, ciphertext))) throw new Error('Invalid encrypted message');
  const decipher = createDecipheriv('aes-128-cbc', key.subarray(16), iv);
  return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
}

export function createRokuHttpHandler({ ingress, deviceIngress, sessions, origin, serverId, localOrigin, allowHttpAdmin = false,
  ticketKey, pairing, approve, renew, guide, ready, now = Date.now }) {
  const invitations = new Map(), challenges = new Map();
  const authorizeAdmin = createAdminRequestAuthorizer({ ingress, sessions });
  const isLoopback = value => value === '::1' || /^127\./.test(value);
  function prune(records) {
    for (const [id, record] of records) if (record.until <= now()) records.delete(id);
  }
  function issueChallenge() {
    if (challenges.size >= 192) fail(429, 'roku_challenge_busy');
    const nonce = randomBytes(16).toString('hex');
    challenges.set(nonce, { until: now() + 30000 });
    return nonce;
  }
  function sealTicket(token, key) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', ticketKey, iv);
    const payload = JSON.stringify({ origin, key: key.toString('hex'), device: hash(token).toString('hex') });
    const bytes = Buffer.concat([cipher.update(payload), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
  }
  function readTicket(value) {
    const packed = Buffer.from(value, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', ticketKey, packed.subarray(0, 12));
    cipher.setAuthTag(packed.subarray(12, 28));
    const record = JSON.parse(Buffer.concat([cipher.update(packed.subarray(28)), cipher.final()]).toString('utf8'));
    if (record.origin !== origin) throw new Error('Invalid ticket origin');
    return { key: Buffer.from(record.key, 'hex'), device: record.device };
  }
  function reply(response, status, value, retryAfter) {
    const body = JSON.stringify(value);
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff',
      ...(status === 429 && retryAfter ? { 'Retry-After': String(retryAfter) } : {}) });
    response.end(body);
  }
  async function dispatch(context, message) {
    const payload = Buffer.from(JSON.stringify(message.body));
    const headers = { 'content-type': 'application/json', 'content-length': String(payload.length),
      ...(message.authorization && { authorization: 'Bearer ' + message.authorization }) };
    const request = Readable.from([payload]);
    Object.assign(request, { headers, rawHeaders: Object.entries(headers).flat(), url: message.path, method: 'POST', complete: true });
    let code, value;
    const response = { writeHead(status) { code = status; }, end(text) { value = JSON.parse(text); } };
    const handler = pairingRoutes.has(message.path) ? pairing : message.path === '/api/v1/guide' ? guide : renew;
    if (!await handler(request, response, context)) throw new Error('Unavailable protected operation');
    return { code, value };
  }
  return async function handle(request, response) {
    const path = request.url?.split('?')[0];
    if (!['/api/v1/admin/roku/invite', '/api/v1/roku/http-challenge', '/api/v1/roku/http-exchange'].includes(path)) return false;
    try {
      if (path === '/api/v1/admin/roku/invite') {
        const { context, authorization } = authorizeAdmin(request);
        if (request.method !== 'POST') fail(405, 'method_not_allowed');
        const loopbackOrigin = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(context.origin);
        if (!context.encrypted && !context.lanBrowserAllowed && !allowHttpAdmin &&
            !(loopbackOrigin && (isLoopback(context.remoteAddress) || context.origin === localOrigin))) {
          fail(403, 'roku_invite_requires_secure_admin');
        }
        if (!ready()) fail(409, 'roku_guide_not_ready');
        const body = await readJsonBody(request);
        if (Object.keys(body).join(',') !== 'code' || typeof body.code !== 'string' || !hex32.test(body.code)) {
          fail(400, 'invalid_roku_setup_code');
        }
        prune(invitations);
        const id = invitationId(body.code);
        if (!invitations.has(id)) {
          if (invitations.size >= 16) fail(429, 'roku_invite_busy');
          invitations.set(id, { key: invitationKey(body.code), authorization, until: now() + inviteLifetimeMs });
        }
        reply(response, 201, { origin, state: 'registered' });
        return true;
      }
      const context = deviceIngress.authorize(request);
      if (request.method !== 'POST') fail(405, 'method_not_allowed');
      if (context.origin !== origin || request.headers.cookie || request.headers.authorization || request.headers['x-plex-token']) {
        fail(403, 'roku_http_transport_denied');
      }
      prune(challenges);
      if (path === '/api/v1/roku/http-challenge') {
        if (Object.keys(await readJsonBody(request)).length) fail(400, 'invalid_roku_challenge');
        reply(response, 200, { nonce: issueChallenge() });
        return true;
      }
      const packet = await readJsonBody(request);
      if (typeof packet.handle !== 'string' || !hex32.test(packet.nonce) || !challenges.has(packet.nonce)) fail(401, 'invalid_roku_exchange');
      const invitation = hex32.test(packet.handle);
      let transport, message;
      try {
        transport = invitation ? invitations.get(packet.handle) : ticketPattern.test(packet.handle) ? readTicket(packet.handle) : null;
        if (!transport || (invitation && transport.until <= now())) throw new Error('Expired invitation');
        message = openRokuMessage(transport.key, packet.sealed);
        if (message.direction !== 'request' || message.nonce !== packet.nonce || message.serverId !== serverId ||
            message.origin !== origin || typeof message.authorization !== 'string' ||
            !message.body || typeof message.body !== 'object' || Array.isArray(message.body) ||
            !(invitation ? pairingRoutes : deviceRoutes).has(message.path)) throw new Error('Invalid protected operation');
        if (invitation && message.path === '/api/v1/pairing/requests') {
          if (transport.deviceCode || transport.busy) throw new Error('Invitation already used');
        } else if (invitation) {
          if (!transport.deviceCode || message.authorization.split('.')[0] !== transport.deviceCode) throw new Error('Wrong pairing request');
        } else if (hash(message.authorization.split('.')[0]).toString('hex') !== transport.device) throw new Error('Wrong paired device');
      } catch { fail(401, 'invalid_roku_exchange'); }
      challenges.delete(packet.nonce);
      if (invitation && transport.busy) fail(429, 'roku_exchange_busy');
      if (invitation) transport.busy = true;
      try {
        let result = await dispatch(context, message);
        if (invitation && result.code === 201 && message.path === '/api/v1/pairing/requests') {
          transport.deviceCode = result.value.deviceCode;
          transport.userCode = result.value.userCode;
        }
        if (invitation && result.code === 200 && message.path === '/api/v1/pairing/proof-authorization') {
          try {
            await approve(transport.userCode, transport.authorization);
            result.value.approved = true;
          } catch {
            result = { code: 409, value: { error: { code: 'roku_approval_failed' } } };
          }
        }
        if (invitation && result.code === 201 && message.path === '/api/v1/pairing/token-managed-authorization') {
          const key = randomBytes(32);
          result.value.httpKey = key.toString('hex');
          result.value.httpTicket = sealTicket(result.value.token, key);
        }
        const next = challenges.size < 192 ? issueChallenge() : '';
        reply(response, 200, { sealed: sealRokuMessage(transport.key, { direction: 'response', nonce: packet.nonce, next, ...result }) });
      } finally { if (invitation) transport.busy = false; }
    } catch (error) {
      const typed = error instanceof AdminSessionError || error instanceof IngressError;
      reply(response, typed ? error.status : 503, { error: { code: typed ? error.code : 'roku_http_unavailable' } }, error.retryAfter);
    }
    return true;
  };
}
