// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Pairing domain only: no HTTP routes, credential issuance or durable store.
import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto';
import { validateAccessGrant } from './access-policy.mjs';

export class PairingError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new PairingError(code); };
const digest = (text) => createHash('sha256').update(text).digest('hex');
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const normalizeCode = (value) => typeof value === 'string' && value.length <= 16 ? value.replaceAll('-', '').toUpperCase() : '';

export function createPairingManager({
  // Monotonic seconds, because pending requests are deliberately not persisted.
  now = () => performance.now() / 1000,
  authorizeAdmin = async () => false,
  // Optional synchronous final guard for adapters with revocable sessions.
  decisionAllowed = () => true,
  resolveGrant = async () => null,
} = {}) {
  const requests = new Map();
  const userCodes = new Map();
  const starts = [];
  const remove = (entry) => { requests.delete(entry.key); userCodes.delete(entry.userKey); };
  function prune() {
    const time = now();
    for (const entry of requests.values()) if (entry.expiresAt <= time) remove(entry);
    while (starts.length && starts[0] <= time - 60) starts.shift();
  }
  function fromDevice(code) {
    prune();
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) fail('invalid_device_code');
    const entry = requests.get(digest(code));
    if (!entry) fail('invalid_device_code');
    return entry;
  }
  async function forAdmin(userCode, credential) {
    // Authenticate before looking up a short code. Fail closed on adapter error.
    let allowed = false;
    try { allowed = await authorizeAdmin(credential); } catch { /* deny */ }
    if (allowed !== true) fail('admin_required');
    prune();
    const code = normalizeCode(userCode);
    const entry = code.length === 8 ? userCodes.get(digest(code)) : null;
    if (!entry) fail('invalid_user_code');
    if (entry.state !== 'pending') fail('already_decided');
    return entry;
  }
  function current(entry) {
    prune();
    if (requests.get(entry.key) !== entry) fail('invalid_user_code');
    if (entry.state !== 'pending') fail('already_decided');
  }
  function decision(credential) {
    let allowed = false;
    try { allowed = decisionAllowed(credential) === true; } catch { /* deny */ }
    if (!allowed) fail('authorization_changed');
  }
  return {
    begin({ label } = {}) {
      if (typeof label !== 'string' || !label.trim() || label.length > 64 || /[\x00-\x1f\x7f]/.test(label)) fail('invalid_label');
      prune();
      // Both bounds apply even if requests are cancelled immediately.
      if (requests.size >= 32 || starts.length >= 32) fail('pairing_capacity');
      const deviceCode = randomBytes(32).toString('base64url');
      let userCode;
      do { userCode = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join(''); } while (userCodes.has(digest(userCode)));
      const entry = { requestId: randomUUID(), key: digest(deviceCode), userKey: digest(userCode), label: label.trim(), expiresAt: now() + 300, nextPoll: 0, interval: 5, state: 'pending' };
      requests.set(entry.key, entry); userCodes.set(entry.userKey, entry); starts.push(now());
      return { requestId: entry.requestId, deviceCode, userCode: userCode.slice(0, 4) + '-' + userCode.slice(4), expiresIn: 300, interval: 5 };
    },
    poll(deviceCode) {
      const entry = fromDevice(deviceCode);
      if (now() < entry.nextPoll) {
        entry.interval = Math.min(30, entry.interval + 5);
        entry.nextPoll = now() + entry.interval;
        fail('slow_down');
      }
      entry.nextPoll = now() + entry.interval;
      return { state: entry.state, interval: entry.interval };
    },
    async approve(userCode, credential) {
      const entry = await forAdmin(userCode, credential);
      let grant;
      try { grant = validateAccessGrant(await resolveGrant({ requestId: entry.requestId, label: entry.label }, credential)); } catch { fail('provider_access_unverified'); }
      // A slow provider request may finish after cancellation, expiry or another
      // admin decision. Never resurrect it or override the winning decision.
      current(entry);
      decision(credential);
      entry.grant = grant; entry.state = 'approved';
      entry.nextPoll = 0;
      return { state: 'approved' };
    },
    async deny(userCode, credential) {
      const entry = await forAdmin(userCode, credential);
      current(entry); decision(credential); entry.state = 'denied';
      entry.nextPoll = 0;
      return { state: 'denied' };
    },
    cancel(deviceCode) { remove(fromDevice(deviceCode)); },
    consume(deviceCode) {
      const entry = fromDevice(deviceCode);
      if (entry.state === 'pending') fail('authorization_pending');
      if (entry.state === 'denied') fail('access_denied');
      remove(entry);
      return entry.grant;
    },
  };
}
