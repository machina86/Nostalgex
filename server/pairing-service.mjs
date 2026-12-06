// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Internal coordinator. The trusted provider verifier interprets proof input.
// Only its derived grant and expiry survive the verification call.
import { createHash } from 'node:crypto';
import { createPairingManager, PairingError } from './pairing.mjs';
import { validateAccessGrant } from './access-policy.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';

const fail = (code) => { throw new PairingError(code); };
const digest = (value) => createHash('sha256').update(value).digest('hex');
const humanKey = (code) => typeof code === 'string' && code.length <= 16 ? digest(code.replaceAll('-', '').toUpperCase()) : '';

export function createPairingService({ credentials, administratorAuthorization = createAdministratorAuthorizer({ credentials }),
  resolveAccessProof = async () => null, verifyDeviceAccess, scopeAuthority, now = () => Math.floor(Date.now() / 1000),
  monotonicNow = () => performance.now() / 1000 }) {
  if (scopeAuthority && (typeof scopeAuthority.capture !== 'function' || typeof scopeAuthority.isCurrent !== 'function')) {
    throw new Error('Invalid pairing scope authority');
  }
  if (verifyDeviceAccess && (!scopeAuthority || typeof verifyDeviceAccess !== 'function')) {
    throw new Error('Invalid device proof verifier');
  }
  const records = new Map(), byHuman = new Map(), byId = new Map();
  const verifying = new Set();
  let closed = false;
  const remove = (record) => { records.delete(record.key); byHuman.delete(record.human); byId.delete(record.requestId); };
  function prune() {
    for (const record of records.values()) if (!record.issuing && (record.expiresAt <= now() || record.expiresMono <= monotonicNow())) remove(record);
  }
  function ready() { if (closed || !credentials.isAvailable()) fail('pairing_unavailable'); }
  function scopeCurrent(record) {
    try { return !scopeAuthority || scopeAuthority.isCurrent(record.scope) === true; }
    catch { return false; }
  }
  const inTime = record => record.expiresAt > now() && record.expiresMono > monotonicNow();
  const context = record => ({ requestId: record.requestId, label: record.label, ...(record.scope && { scope: record.scope }) });
  function verifiedResult(record, result) {
    if (!result || result.requestId !== record.requestId || !Number.isSafeInteger(result.verifiedUntil) ||
        result.verifiedUntil <= now() || result.verifiedUntil > now() + 3600) fail('provider_access_unverified');
    const grant = validateAccessGrant(result.grant);
    if (record.scope && grant.providerServerId !== record.scope.providerServerId) fail('provider_access_unverified');
    return { grant, verifiedUntil: result.verifiedUntil };
  }
  function admin(credential) {
    ready();
    const actor = administratorAuthorization.authenticate(credential);
    if (actor?.role !== 'admin') fail('admin_required');
    return actor;
  }
  function device(code) {
    ready(); prune();
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) fail('invalid_device_code');
    const record = records.get(digest(code));
    if (!record) fail('invalid_device_code');
    return record;
  }
  const manager = createPairingManager({
    now: monotonicNow,
    authorizeAdmin: async (credential) => administratorAuthorization.authenticate(credential)?.isCurrent() === true,
    decisionAllowed: (credential) => !closed && administratorAuthorization.authenticate(credential)?.isCurrent() === true,
    resolveGrant: async ({ requestId }, credential) => {
      const actor = admin(credential), record = byId.get(requestId);
      if (!record) fail('invalid_user_code');
      if (!scopeCurrent(record)) fail('authorization_changed');
      const result = verifyDeviceAccess ? record.deviceProof : await resolveAccessProof(context(record), actor);
      if (closed || record.cancelled || byId.get(requestId) !== record || record.expiresMono <= monotonicNow()
          || record.expiresAt <= now() || !credentials.isAdministratorId(actor.id) || !actor.isCurrent() ||
          !scopeCurrent(record)) fail('authorization_changed');
      const { grant, verifiedUntil } = verifiedResult(record, result);
      record.proof = { grant, validUntil: verifiedUntil, administratorId: actor.id, authorization: actor };
      return grant;
    },
  });
  async function cancelIssuing(record) {
    record.cancelled = true;
    try { await record.inflight; } catch (error) {
      if (['pairing_cancelled', 'pairing_expired', 'authorization_changed'].includes(error.code)) return;
      throw error; // Failed durable cleanup must not be reported as success.
    }
    fail('issuance_already_completed');
  }
  return {
    begin(input) {
      ready(); prune();
      if (records.size >= 32) fail('pairing_capacity'); // Includes writes in flight.
      const scope = scopeAuthority?.capture(input);
      if (scopeAuthority && !scope) fail('pairing_unavailable');
      const startedAt = now(), startedMono = monotonicNow();
      const request = manager.begin(input);
      const record = { key: digest(request.deviceCode), human: humanKey(request.userCode), requestId: request.requestId,
        label: input.label.trim(), expiresAt: startedAt + request.expiresIn, expiresMono: startedMono + request.expiresIn, scope };
      records.set(record.key, record); byHuman.set(record.human, record); byId.set(record.requestId, record);
      return request;
    },
    async proveDevice(code, input) {
      const record = device(code);
      if (!verifyDeviceAccess) fail('pairing_unavailable');
      if (record.verifying || record.approving || record.proof || record.issuing) fail('approval_in_progress');
      if (verifying.size >= 32) fail('pairing_capacity');
      const current = () => !closed && !record.cancelled && records.get(record.key) === record &&
        credentials.isAvailable() && inTime(record) && scopeCurrent(record);
      if (!current()) fail('authorization_changed');
      record.deviceProof = undefined;
      record.verifying = true;
      const operation = (async () => {
        try {
          const result = await verifyDeviceAccess(context(record), input, current);
          if (!current()) fail('authorization_changed');
          record.deviceProof = { requestId: record.requestId, ...verifiedResult(record, result) };
          return { state: 'provider_verified' };
        } catch {
          fail(current() ? 'provider_access_unverified' : 'authorization_changed');
        } finally { record.verifying = false; }
      })();
      verifying.add(operation);
      try { return await operation; }
      finally { verifying.delete(operation); }
    },
    // Trusted in-process proof adapter only; contains no device/human secrets.
    requestContext(requestId) {
      ready(); prune();
      const record = byId.get(requestId);
      if (!record || record.cancelled || !scopeCurrent(record)) return null;
      return Object.freeze({ requestId: record.requestId, expiresAt: record.expiresAt, expiresMono: record.expiresMono,
        state: record.issuing ? 'issuing' : record.approving ? 'approving' : record.proof ? 'approved' : 'pending' });
    },
    review(code, credential) {
      admin(credential); prune();
      const record = byHuman.get(humanKey(code));
      if (!record || record.cancelled || !scopeCurrent(record)) fail('invalid_user_code');
      return { label: record.label, expiresAt: record.expiresAt,
        state: record.issuing ? 'issuing' : record.proof ? 'approved' : record.deviceProof?.verifiedUntil > now() ? 'provider_verified' : 'pending' };
    },
    poll(code) {
      const record = device(code);
      if (!record.issuing) return manager.poll(code);
      if (record.nextPoll > monotonicNow()) fail('slow_down');
      record.nextPoll = monotonicNow() + 5;
      return { state: 'issuing', interval: 5 };
    },
    async approve(code, credential) {
      admin(credential); prune();
      const record = byHuman.get(humanKey(code));
      if (!record) fail('invalid_user_code');
      if (record.verifying || record.approving || record.issuing) fail('approval_in_progress');
      record.approving = true;
      const previousProof = record.proof;
      try {
        const approved = await manager.approve(code, credential);
        if (!scopeCurrent(record)) fail('authorization_changed');
        return approved;
      }
      catch (error) { record.proof = previousProof; throw error; }
      finally { record.approving = false; }
    },
    async deny(code, credential) {
      admin(credential); prune();
      const record = byHuman.get(humanKey(code));
      if (!record) fail('invalid_user_code');
      if (record.issuing) { await cancelIssuing(record); return { state: 'denied' }; }
      const result = await manager.deny(code, credential);
      record.proof = record.deviceProof = undefined; record.cancelled = true;
      return result;
    },
    async cancel(code) {
      const record = device(code);
      if (record.issuing) await cancelIssuing(record);
      else { manager.cancel(code); remove(record); }
      return { state: 'cancelled' };
    },
    async issue(code, { expiresIn } = {}) {
      const record = device(code);
      if (record.issuing) return Promise.reject(new PairingError('issuance_in_progress'));
      const grant = manager.consume(code);
      record.issuing = true;
      record.inflight = (async () => {
        const proof = record.proof;
        if (!proof || proof.validUntil <= now() || !credentials.isAdministratorId(proof.administratorId) ||
            !proof.authorization.isCurrent() || !scopeCurrent(record)) fail('authorization_changed');
        const grantValidUntil = expiresIn === undefined ? proof.validUntil : Math.min(proof.validUntil, now() + expiresIn);
        let issued;
        try { issued = await credentials.issueVerifiedDevice({
          deviceCode: code, pairingExpiresAt: Math.min(record.expiresAt, now() + Math.floor(record.expiresMono - monotonicNow())),
          label: record.label, grant, grantValidUntil, expiresIn, administratorId: proof.administratorId,
          scopeEpoch: record.scope?.scopeEpoch,
          authorize: () => !closed && !record.cancelled && proof.authorization.isCurrent() && scopeCurrent(record),
        }); } catch (error) {
          if (error.code === 'admin_authorization_changed' && (record.cancelled || closed)) fail('pairing_cancelled');
          throw error;
        }
        const invalid = record.cancelled || closed ? 'pairing_cancelled'
          : record.expiresAt <= now() || record.expiresMono <= monotonicNow() ? 'pairing_expired'
          : proof.validUntil <= now() || !credentials.isAdministratorId(proof.administratorId) || !proof.authorization.isCurrent() ||
            !scopeCurrent(record) || !credentials.authenticate(issued.token) ? 'authorization_changed' : null;
        if (invalid) { await credentials.discardIssuedDevice(issued); fail(invalid); }
        remove(record); // Delivery linearizes here; later cancellation must not claim success.
        return issued;
      })().finally(() => remove(record));
      return record.inflight;
    },
    async close() {
      closed = true;
      const inflight = [...records.values()].filter((r) => r.issuing).map((r) => { r.cancelled = true; return r.inflight; });
      const results = await Promise.allSettled(inflight);
      await Promise.allSettled([...verifying]);
      records.clear(); byHuman.clear(); byId.clear();
      if (results.some((r) => r.status === 'rejected' && !['pairing_cancelled', 'pairing_expired', 'authorization_changed'].includes(r.reason.code))) fail('issuance_cleanup_failed');
    },
  };
}
