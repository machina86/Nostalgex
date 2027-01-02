// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { BlockList, isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { transportAllowed } from './access-policy.mjs';

// Fixed public errors contain no headers, URLs, addresses or credentials.
export class IngressError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const deny = (status, code) => { throw new IngressError(status, code); };
function address(value) {
  if (typeof value !== 'string' || value.includes('%') || !isIP(value)) return null;
  if (isIP(value) === 4) return value;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}
function origin(value) {
  if (typeof value !== 'string' || value.length > 256 || /[\s,\\?#%]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) return null;
    // Reject paths and ambiguous URL spellings, but allow an explicit default port.
    if (!/^https?:\/\/(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(:[0-9]{1,5})?$/.test(value)) return null;
    return url.origin;
  } catch { return null; }
}
function headersOf(request) {
  const result = new Map();
  let bytes = 0;
  if (!Array.isArray(request.rawHeaders) || request.rawHeaders.length > 128) deny(431, 'headers_too_large');
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i].toLowerCase(), value = request.rawHeaders[i + 1];
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 4;
    if (bytes > 8192) deny(431, 'headers_too_large');
    // Node may discard or join duplicates. Inspect the original wire fields.
    if (result.has(key)) deny(400, 'invalid_headers');
    result.set(key, value);
  }
  return result;
}

// One policy per protected route class/process. Both success and failure consume
// an attempt. Never evict live peer buckets to make room for an attacker.
export function createAttemptLimiter({ now = () => performance.now(), onLimit, peerLimit = 30 } = {}) {
  let start = now(), total = 0, reported = false;
  const peers = new Map();
  return (peer) => {
    const time = now();
    if (!Number.isFinite(time) || time < start) deny(503, 'ingress_unavailable');
    if (time - start >= 60_000) { start = time; total = 0; reported = false; peers.clear(); }
    function exhausted() {
      const error = new IngressError(429, 'too_many_attempts');
      error.retryAfter = Math.ceil((60_000 - (time - start)) / 1000);
      if (!reported) {
        reported = true;
        onLimit?.(error.retryAfter);
      }
      throw error;
    }
    if (++total > 120) exhausted();
    const key = address(peer);
    if (!key) deny(403, 'transport_denied');
    const count = (peers.get(key) || 0) + 1;
    if (count > peerLimit) exhausted();
    peers.set(key, count); // At most 120 entries, bounded by the global budget.
  };
}

export function createLanHttpNetworks(value, lanAddress) {
  const networks = new BlockList();
  if (value === 'off') return networks;
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length > 16) throw new Error('Too many LAN HTTP networks');
  for (const entry of entries) {
    const [ip, bits, extra] = (entry === 'auto' ? `${lanAddress}/24` : entry).split('/');
    const prefix = Number(bits);
    const privateAddress = transportAllowed({ allowLanHttp: true, remoteAddress: ip }) && !ip.startsWith('127.');
    const minimum = ip.startsWith('10.') ? 8 : ip.startsWith('172.') ? 12 : 16;
    if (extra !== undefined || isIP(ip) !== 4 || !privateAddress || !/^[1-9][0-9]?$/.test(bits) || prefix < minimum || prefix > 32) {
      throw new Error('LAN HTTP networks must be private IPv4 CIDRs');
    }
    networks.addSubnet(ip, prefix, 'ipv4');
  }
  return networks;
}

// Internal adapter for future protected routes. No caller body supplies trust.
// Single trusted hop only: a private Unix listener or exact proxy IPs.
// Proxies MUST overwrite X-Forwarded-For/Proto, preserve Host for validation,
// and strip all other forwarding headers.
export function createIngressPolicy({ origins, allowLanHttp = false, allowHttpAdmin = true, browserLocalOrigin,
  lanHttpNetworks, trustedProxyAddresses = [], trustedProxySocket = false, now, onLimit, guidePages = false } = {}) {
  if (!Array.isArray(origins) || !origins.length || origins.length > 16
      || origins.some((value) => !origin(value)) || typeof allowLanHttp !== 'boolean' || typeof allowHttpAdmin !== 'boolean'
      || !Array.isArray(trustedProxyAddresses) || trustedProxyAddresses.length > 16
      || trustedProxyAddresses.some((value) => !address(value))
      || typeof trustedProxySocket !== 'boolean' || (trustedProxySocket && trustedProxyAddresses.length)) {
    throw new Error('Invalid ingress configuration');
  }
  const expected = new Set(origins.map(origin));
  const proxies = new Set(trustedProxyAddresses.map(address));
  // A paginated guide window can use up to 64 requests. Compose routes
  // every browser through a single Unix peer. Keep the global 120 cap.
  const limit = createAttemptLimiter({ now, onLimit, peerLimit: guidePages && trustedProxySocket ? 120 : 30 });
  return Object.freeze({
    authorize(request, { browser = false } = {}) {
      const remoteAddress = request.socket.remoteAddress;
      // Node's Unix connections have no IP peer. Use one budget for the shared
      // socket, just as for a TCP proxy. The parsed client IP is never the key.
      const socketProxy = trustedProxySocket && remoteAddress === undefined;
      limit(socketProxy ? '127.0.0.1' : remoteAddress);
      if (trustedProxySocket && !socketProxy) deny(403, 'transport_denied');
      const headers = headersOf(request);
      const socketPeer = address(remoteAddress);
      let peer = socketPeer, encrypted = request.socket.encrypted === true;
      const forwarded = [...headers.keys()].filter((key) => key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-'));
      if (socketProxy || proxies.has(socketPeer)) {
        if (forwarded.length !== 2 || !headers.has('x-forwarded-for') || !headers.has('x-forwarded-proto')) deny(400, 'invalid_forwarding');
        peer = address(headers.get('x-forwarded-for'));
        const protocol = headers.get('x-forwarded-proto');
        if (!peer || !['http', 'https'].includes(protocol)) deny(400, 'invalid_forwarding');
        encrypted = protocol === 'https';
      } else if (forwarded.length) deny(400, 'invalid_forwarding');
      if (!transportAllowed({ encrypted, allowLanHttp, remoteAddress: peer })) deny(403, 'transport_denied');
      const scheme = encrypted ? 'https' : 'http';
      const effectiveOrigin = origin(`${scheme}://${headers.get('host') || ''}`);
      if (!effectiveOrigin || !expected.has(effectiveOrigin)) deny(403, 'host_denied');
      const localBrowser = effectiveOrigin === browserLocalOrigin && (peer === '::1' || peer.startsWith('127.'));
      const peerOnLan = Boolean(lanHttpNetworks) && isIP(peer) === 4 && lanHttpNetworks.check(peer, 'ipv4');
      const lanBrowserAllowed = !encrypted && peerOnLan;
      if (browser && lanHttpNetworks && !encrypted && !localBrowser && !lanBrowserAllowed) deny(403, 'lan_http_subnet_denied');
      if (browser && !encrypted && !allowHttpAdmin && !localBrowser) deny(403, 'admin_https_required');
      const suppliedOrigin = headers.get('origin');
      if ((browser && !suppliedOrigin) || (suppliedOrigin !== undefined
          && (origin(suppliedOrigin) !== effectiveOrigin || suppliedOrigin.endsWith('/')))) deny(403, 'origin_denied');
      const site = headers.get('sec-fetch-site');
      if (site !== undefined && !['same-origin', 'none'].includes(site)) deny(403, 'origin_denied');
      if (typeof request.url !== 'string' || request.url.length > 1024) deny(414, 'uri_too_long');
      // Protected endpoints use exact paths. No query credentials, absolute URLs,
      // encoded separators or alternate path normalization at another hop.
      if (!/^\/api\/v1\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(request.url)) deny(400, 'invalid_target');
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) deny(405, 'method_not_allowed');
      return Object.freeze({ remoteAddress: peer, encrypted, origin: effectiveOrigin, ...(lanBrowserAllowed && { lanBrowserAllowed }),
        ...(browser && (localBrowser || peerOnLan) && { browserOnLocalNetwork: true }) });
    },
  });
}

// Call only AFTER authorize/authentication/CSRF checks and route selection.
// Never pass the resulting object directly into trusted domain constructors.
// The caller must close the response connection on any error, including timeout.
export function readJsonBody(request, { timeoutMs = 5000 } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 5000) throw new Error('Invalid body timeout');
  const headers = headersOf(request);
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers.get('content-type') || '')
      || headers.has('content-encoding')) deny(415, 'unsupported_body');
  const length = headers.get('content-length');
  if (length !== undefined && (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) > 16384)) deny(413, 'body_too_large');
  if (headers.has('transfer-encoding') && (length !== undefined || headers.get('transfer-encoding') !== 'chunked')) deny(400, 'invalid_body');
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => finish(new IngressError(408, 'body_timeout')), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      request.off('data', data); request.off('end', end);
      request.off('aborted', aborted); request.off('error', aborted); request.off('close', closed);
    }
    function finish(error, value) {
      cleanup();
      if (error) { request.pause(); reject(error); } else resolve(value);
    }
    function aborted() { finish(new IngressError(400, 'invalid_body')); }
    function closed() { if (!request.complete) aborted(); }
    function data(chunk) {
      size += chunk.length;
      if (size > 16384) return finish(new IngressError(413, 'body_too_large'));
      chunks.push(chunk);
    }
    function end() {
      if ((length !== undefined && Number(length) !== size) || request.rawTrailers?.length) return aborted();
      let value;
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!value || typeof value !== 'object' || Array.isArray(value)) return aborted();
      } catch { return aborted(); }
      finish(null, value);
    }
    request.on('data', data); request.once('end', end);
    request.once('aborted', aborted); request.once('error', aborted); request.once('close', closed);
    if (request.destroyed) aborted();
  });
}
