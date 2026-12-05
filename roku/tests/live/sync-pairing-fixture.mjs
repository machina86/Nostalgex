// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomBytes, randomUUID } from 'node:crypto';
import { PairingError } from '../../../server/pairing.mjs';
import { createPairingService } from '../../../server/pairing-service.mjs';
import { PlexAccessError } from '../../../server/plex-access.mjs';

export function createSyntheticPairing({ fixtureDeviceCode, fixtureAuthorizationProof, onObservation }) {
  const now = () => Math.floor(Date.now() / 1000);
  const pending = new Map(), issued = new Map();
  const active = new Map();
  const admin = Object.freeze({ id: randomUUID(), role: 'admin', isCurrent: () => true });
  const grant = { providerKind: 'plex', providerServerId: 'fixture-plex', principalId: 'fixture-account', libraryIds: ['1'] };
  const scope = Object.freeze({ providerServerId: grant.providerServerId, scopeEpoch: randomUUID() });
  const credentials = {
    isAvailable: () => true,
    isAdministratorId: id => id === admin.id,
    authenticate: token => active.has(token),
    getScopedDevice(token, { forRenewal = false } = {}) {
      const record = active.get(token);
      return record?.expiresAt > now() && (forRenewal || record.validUntil > now()) ? record : null;
    },
    async issueVerifiedDevice({ deviceCode, pairingExpiresAt, authorize }) {
      if (!authorize()) throw new PairingError('authorization_changed');
      const token = 'nx_device_' + randomBytes(32).toString('base64url');
      issued.set(deviceCode, { token, pairingExpiresAt });
      const device = { id: randomUUID(), expiresAt: now() + 300, validUntil: now() - 1 };
      active.set(token, device);
      return { token, deviceId: device.id, expiresAt: device.expiresAt };
    },
    async discardIssuedDevice({ token }) { active.delete(token); },
    async recoverScopedPairing(code) {
      const receipt = issued.get(code);
      if (!receipt || receipt.pairingExpiresAt <= now()) return false;
      active.delete(receipt.token);
      return true;
    },
  };
  const service = createPairingService({
    credentials, now, administratorAuthorization: { authenticate: actor => actor === admin ? admin : null },
    scopeAuthority: { capture: input => input.providerServerId === scope.providerServerId ? scope : null, isCurrent: current => current === scope },
    async verifyDeviceAccess({ requestId }, { accountToken }) {
      return accountToken === fixtureAuthorizationProof ? { requestId, grant, verifiedUntil: now() + 300 } : null;
    },
  });
  const pairing = {
    ...service,
    begin(input) {
      const time = now();
      for (const [code, record] of pending) if (record.expiresAt <= time) pending.delete(code);
      for (const [code, receipt] of issued) {
        if (receipt.pairingExpiresAt > time) continue;
        active.delete(receipt.token);
        issued.delete(code);
      }
      const request = service.begin(input);
      pending.set(request.deviceCode, { userCode: request.userCode, expiresAt: time + request.expiresIn });
      return request;
    },
    async proveDevice(code, proof) {
      if (code === fixtureDeviceCode) {
        if (proof.accountToken !== fixtureAuthorizationProof) throw new PairingError('provider_access_unverified');
        onObservation({ probe: 'proof-endpoint', authorization: true, method: 'POST' });
        return { state: 'provider_verified' };
      }
      const verified = await service.proveDevice(code, proof);
      // The hardware fixture performs the administrator action in process.
      await service.approve(pending.get(code)?.userCode, admin);
      pending.delete(code);
      return verified;
    },
    async cancel(code) {
      const result = await service.cancel(code);
      pending.delete(code);
      return result;
    },
  };
  return { pairing, credentials, async renew(token, proof) {
    const device = credentials.getScopedDevice(token, { forRenewal: true });
    if (!device) throw new PlexAccessError('device_authentication_required');
    if (proof !== fixtureAuthorizationProof) throw new PlexAccessError('provider_auth_failed');
    device.validUntil = device.expiresAt;
    return { validUntil: device.validUntil };
  } };
}
