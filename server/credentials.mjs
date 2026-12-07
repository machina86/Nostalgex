// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Local, single-backend credential persistence. Never expose these methods
// directly as HTTP routes; issuance/grant refresh require a trusted verifier.
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:net';
import { constants } from 'node:fs';
import { open, mkdir, realpath, rename, link, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { loadIdentity } from './identity.mjs';
import { validateAccessGrant, allowsLibraryRead } from './access-policy.mjs';

export class CredentialError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new CredentialError(code); };
const hash = (text) => createHash('sha256').update(text).digest('hex');
const token = (role) => `nx_${role}_${randomBytes(32).toString('base64url')}`;
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const hashed = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const stamp = (v) => Number.isSafeInteger(v) && v >= 0;
const labelValid = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 64 && !/[\x00-\x1f\x7f]/.test(v);
const keys = (v, expected) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === expected;
const MAX_AGE = 30 * 86400;
const MAX_BYTES = 1024 * 1024;

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function writeExclusive(file, text) {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(dirname(file));
}
async function save(file, value, initial = false) {
  const text = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(text) > MAX_BYTES) fail('credential_capacity');
  const temporary = join(dirname(file), `.credentials-${randomUUID()}.tmp`);
  try {
    await writeExclusive(temporary, text);
    if (initial) await link(temporary, file); // Never replace an existing bootstrap.
    else await rename(temporary, file);
    await syncDirectory(dirname(file));
  } finally { await unlink(temporary).catch(() => {}); }
}
async function read(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_BYTES || (info.mode & 0o077) !== 0) fail('invalid_credential_store');
    const text = await handle.readFile('utf8');
    if (Buffer.byteLength(text) > MAX_BYTES) fail('invalid_credential_store');
    return JSON.parse(text);
  } finally { await handle.close(); }
}

// A Linux abstract socket prevents cooperating processes in this network
// namespace from opening the same canonical directory simultaneously. The
// kernel releases it even on SIGKILL; there is no stale lock file to delete.
// Deploy exactly one backend per data volume; this is not a distributed lock.
async function context(directory) {
  if (process.platform !== 'linux') fail('linux_storage_required');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  const lock = createServer((socket) => socket.destroy());
  let healthy = false;
  lock.on('error', () => { healthy = false; });
  lock.listen('\0nostalgex-credentials-' + hash(root));
  try { await once(lock, 'listening'); } catch { fail('credential_store_in_use'); }
  healthy = true; lock.unref();
  const release = () => new Promise((done) => lock.close(() => { healthy = false; done(); }));
  try {
    const serverId = await loadIdentity(root);
    return { root, serverId, file: join(root, 'credentials.json'), healthy: () => healthy, release };
  } catch (error) { await release(); throw error; }
}
function snapshotGrant(grant) {
  try { return validateAccessGrant(grant); } catch { fail('invalid_access_proof'); }
}
async function tokenOutput(file, root) {
  const path = resolve(file);
  const output = join(await realpath(dirname(path)), basename(path));
  if (output === root || output.startsWith(root + '/')) fail('separate_token_file_required');
  return output;
}
function proof(grant, validUntil, time, expiresAt) {
  const scope = snapshotGrant(grant);
  if (Buffer.byteLength(JSON.stringify(scope)) > 8192 || !stamp(validUntil)
      || validUntil <= time || validUntil > time + 3600 || validUntil > expiresAt) fail('invalid_access_proof');
  return scope;
}
function validate(state, serverId) {
  const administrator = state?.administrator;
  const validOwner = keys(administrator, 'createdAt,id,plexOwnerHash,tokenHash') &&
    (administrator.plexOwnerHash === null || hashed(administrator.plexOwnerHash));
  if (!keys(state, 'administrator,devices,schemaVersion,serverId,usedPairings') || state.schemaVersion !== 1 || state.serverId !== serverId
      || (!validOwner && !keys(administrator, 'createdAt,id,tokenHash')) || !uuid(administrator.id) || !hashed(administrator.tokenHash) || !stamp(administrator.createdAt)
      || !Array.isArray(state.devices) || state.devices.length > 64 || !Array.isArray(state.usedPairings) || state.usedPairings.length > 160) fail('invalid_credential_store');
  const ids = new Set([state.administrator.id]), hashes = new Set([state.administrator.tokenHash]), pairings = new Set();
  for (const device of state.devices) {
    const legacy = keys(device, 'createdAt,expiresAt,grant,grantValidUntil,id,label,tokenHash');
    const scoped = keys(device, 'createdAt,expiresAt,grant,grantValidUntil,id,label,scopeEpoch,tokenHash') && uuid(device.scopeEpoch);
    if ((!legacy && !scoped) || !uuid(device.id) || ids.has(device.id)
        || !hashed(device.tokenHash) || hashes.has(device.tokenHash) || !labelValid(device.label) || !stamp(device.createdAt)
        || !stamp(device.expiresAt) || device.expiresAt <= device.createdAt || device.expiresAt - device.createdAt > MAX_AGE
        || !stamp(device.grantValidUntil) || device.grantValidUntil <= device.createdAt || device.grantValidUntil > device.expiresAt
        || Buffer.byteLength(JSON.stringify(validateAccessGrant(device.grant))) > 8192) fail('invalid_credential_store');
    ids.add(device.id); hashes.add(device.tokenHash);
  }
  for (const pairing of state.usedPairings) {
    if (!keys(pairing, 'deviceId,expiresAt,hash') || !uuid(pairing.deviceId) || !hashed(pairing.hash) || pairings.has(pairing.hash) || !stamp(pairing.expiresAt)) fail('invalid_credential_store');
    pairings.add(pairing.hash);
  }
}
function matches(secret, expected, role) {
  if (typeof secret !== 'string' || !new RegExp(`^nx_${role}_[A-Za-z0-9_-]{43}$`).test(secret)) return false;
  return timingSafeEqual(Buffer.from(hash(secret), 'hex'), Buffer.from(expected, 'hex'));
}

export async function bootstrapAdministrator({ dataDirectory, tokenFile, allowPlexClaim = false, now = () => Math.floor(Date.now() / 1000) }) {
  const ctx = await context(dataDirectory);
  try {
    // Any existing file, even a corrupt one, must not be replaced by bootstrap.
    try { const handle = await open(ctx.file, constants.O_RDONLY | constants.O_NOFOLLOW); await handle.close(); fail('already_initialized'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const secret = token('admin');
    const state = { schemaVersion: 1, serverId: ctx.serverId, administrator: { id: randomUUID(), tokenHash: hash(secret), createdAt: now() }, devices: [], usedPairings: [] };
    if (allowPlexClaim) state.administrator.plexOwnerHash = null;
    validate(state, ctx.serverId);
    const output = await tokenOutput(tokenFile, ctx.root);
    await writeExclusive(output, secret + '\n');
    await save(ctx.file, state, true);
    return { administratorId: state.administrator.id };
  } finally { await ctx.release(); }
}

export async function openCredentialStore({ dataDirectory, now = () => Math.floor(Date.now() / 1000) }) {
  const ctx = await context(dataDirectory);
  let state;
  try { state = await read(ctx.file); validate(state, ctx.serverId); }
  catch { await ctx.release(); fail('invalid_credential_store'); }
  let tail = Promise.resolve(), closed = false, closing = false, failed = false, closePromise;
  const available = () => !closed && !closing && !failed && ctx.healthy();
  function identify(secret, snapshot = state) {
    if (matches(secret, snapshot.administrator.tokenHash, 'admin')) return { role: 'admin', id: snapshot.administrator.id };
    const record = snapshot.devices.find((d) => d.expiresAt > now() && matches(secret, d.tokenHash, 'device'));
    return record ? { role: 'device', id: record.id, expiresAt: record.expiresAt } : null;
  }
  function deviceRecord(secret) {
    const actor = available() && identify(secret);
    return actor?.role === 'device' ? state.devices.find((d) => d.id === actor.id) : null;
  }
  function requireAdmin(secret, snapshot) { if (identify(secret, snapshot)?.role !== 'admin') fail('admin_required'); }
  const authorized = (check) => { try { return check === undefined || (typeof check === 'function' && check() === true); } catch { return false; } };
  function mutate(change, authorize) {
    if (!available()) return Promise.reject(new CredentialError('credential_store_unavailable'));
    const operation = tail.then(async () => {
      if (closed || failed || !ctx.healthy()) fail('credential_store_unavailable');
      if (!authorized(authorize)) fail('admin_authorization_changed');
      const draft = structuredClone(state);
      draft.devices = draft.devices.filter((d) => d.expiresAt > now());
      draft.usedPairings = draft.usedPairings.filter((p) => p.expiresAt > now());
      const result = await change(draft);
      validate(draft, ctx.serverId);
      if (!authorized(authorize)) fail('admin_authorization_changed');
      try { await save(ctx.file, draft); }
      catch { failed = true; fail('credential_persistence_failed'); }
      state = draft;
      return result; // Never deliver a newly issued secret before persistence.
    });
    tail = operation.catch(() => {});
    return operation;
  }
  return {
    isAvailable() { return available(); },
    isAdministratorId(id) { return available() && state.administrator.id === id; },
    authenticate(secret) { return available() ? identify(secret) : null; },
    plexOwnerState() {
      if (!available()) fail('credential_store_unavailable');
      const owner = state.administrator.plexOwnerHash;
      return owner === undefined ? 'unlinked' : owner === null ? 'claimable' : 'linked';
    },
    plexAdministratorId(principal) {
      return available() && state.administrator.plexOwnerHash === hash(principal) ? state.administrator.id : null;
    },
    linkPlexOwner(principal, authorize) {
      return mutate((draft) => {
        const owner = draft.administrator.plexOwnerHash;
        if (typeof owner === 'string' || (owner === undefined && !authorize)) fail('plex_owner_already_set');
        draft.administrator.plexOwnerHash = hash(principal);
      }, authorize);
    },
    authorizeLibrary(secret, resource) {
      const device = deviceRecord(secret);
      return !!device && device.grantValidUntil > now() && allowsLibraryRead(device.grant, resource);
    },
    // Trusted read adapter. Existing unbound credentials cannot read a canonical guide.
    getScopedDevice(secret, { forRenewal = false } = {}) {
      const device = deviceRecord(secret);
      if (!device?.scopeEpoch || (!forRenewal && device.grantValidUntil <= now())) return null;
      const { id, scopeEpoch, grant, grantValidUntil } = device;
      return { id, scopeEpoch, grant: snapshotGrant(grant), grantValidUntil };
    },
    // Internal verifier/issuance adapter only. This is NOT a public enrollment
    // method and does not turn a caller-provided grant into provider proof.
    // authorize is trusted synchronous code, never JSON. The coordinator still
    // owns post-persistence invalidation/discard before delivering any token.
    async issueVerifiedDevice({ deviceCode, pairingExpiresAt, label, grant, grantValidUntil, scopeEpoch, expiresIn = MAX_AGE, administratorId, authorize }) {
      const verified = snapshotGrant(grant);
      return mutate((draft) => {
        const time = now();
        if (administratorId !== undefined && administratorId !== draft.administrator.id) fail('admin_authorization_changed');
        if (typeof deviceCode !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(deviceCode) || !stamp(pairingExpiresAt)
            || pairingExpiresAt <= time || pairingExpiresAt > time + 300 || !labelValid(label)
            || (scopeEpoch !== undefined && !uuid(scopeEpoch))
            || !Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_AGE) fail('invalid_issuance');
        const codeHash = hash(deviceCode);
        if (draft.usedPairings.some((p) => p.hash === codeHash)) fail('pairing_already_issued');
        if (draft.devices.length >= 64 || draft.usedPairings.length >= 160) fail('credential_capacity');
        const scope = proof(verified, grantValidUntil, time, time + expiresIn);
        const secret = token('device'), id = randomUUID();
        draft.devices.push({ id, tokenHash: hash(secret), label: label.trim(), createdAt: time, expiresAt: time + expiresIn,
          grant: scope, grantValidUntil, ...(scopeEpoch === undefined ? {} : { scopeEpoch }) });
        draft.usedPairings.push({ hash: codeHash, expiresAt: pairingExpiresAt, deviceId: id });
        return { deviceId: id, token: secret, expiresAt: time + expiresIn };
      }, authorize);
    },
    async updateVerifiedGrant(deviceId, grant, grantValidUntil) {
      const verified = snapshotGrant(grant);
      return mutate((draft) => {
        const device = draft.devices.find((d) => d.id === deviceId);
        if (!device) fail('unknown_device');
        const scope = proof(verified, grantValidUntil, now(), device.expiresAt);
        for (const key of ['providerKind', 'providerServerId', 'principalId']) if (scope[key] !== device.grant[key]) fail('grant_identity_changed');
        device.grant = scope; device.grantValidUntil = grantValidUntil;
      });
    },
    // Renewal carries independently verified provider evidence and keeps the
    // original grant. The serialized check prevents a concurrent grant edit
    // from inheriting a renewal based on an older snapshot.
    renewScopedGrant(secret, expected, verifiedGrant, verifiedUntil, authorize) {
      const verified = snapshotGrant(verifiedGrant);
      return mutate(draft => {
        const actor = identify(secret, draft);
        const device = actor?.role === 'device' && draft.devices.find(d => d.id === expected.id && d.id === actor.id);
        if (!device || !device.scopeEpoch || device.scopeEpoch !== expected.scopeEpoch ||
            !isDeepStrictEqual(device.grant, expected.grant)) fail('grant_identity_changed');
        if (!stamp(verifiedUntil)) fail('invalid_access_proof');
        const validUntil = Math.min(verifiedUntil, device.expiresAt);
        proof(verified, validUntil, now(), device.expiresAt);
        if (!device.grant.libraryIds.every(libraryId => allowsLibraryRead(verified, { ...device.grant, libraryId }))) {
          fail('grant_identity_changed');
        }
        device.grantValidUntil = Math.max(device.grantValidUntil, validUntil);
        return { validUntil: device.grantValidUntil };
      }, authorize);
    },
    listDevices(adminSecret) {
      if (!available()) fail('credential_store_unavailable');
      requireAdmin(adminSecret, state);
      return state.devices.filter((d) => d.expiresAt > now()).map(({ id, label, createdAt, expiresAt, grantValidUntil }) => ({ id, label, createdAt, expiresAt, grantValidUntil }));
    },
    discardIssuedDevice({ deviceId, token: secret }) {
      return mutate((draft) => {
        const record = draft.devices.find((d) => d.id === deviceId);
        if (!record) return false; // Already revoked/expired is already unusable.
        if (!matches(secret, record.tokenHash, 'device')) fail('invalid_issued_credential');
        draft.devices = draft.devices.filter((d) => d.id !== deviceId);
        return true;
      });
    },
    findIssuedDevice(adminSecret, deviceCode) {
      if (!available()) fail('credential_store_unavailable');
      requireAdmin(adminSecret, state);
      if (typeof deviceCode !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) fail('invalid_issuance');
      const receipt = state.usedPairings.find((p) => p.expiresAt > now() && p.hash === hash(deviceCode));
      return receipt ? { deviceId: receipt.deviceId, active: state.devices.some((d) => d.id === receipt.deviceId && d.expiresAt > now()) } : null;
    },
    async recoverScopedPairing(deviceCode) {
      if (!available()) fail('credential_store_unavailable');
      if (typeof deviceCode !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) return false;
      const codeHash = hash(deviceCode);
      // Unknown codes must not generate disk writes. The receipt remains a
      // replay guard after recovery until the original pairing deadline.
      const receipt = state.usedPairings.find(row => row.hash === codeHash && row.expiresAt > now());
      if (!receipt) return false;
      const issued = state.devices.find(device => device.id === receipt.deviceId);
      if (!issued) return true;
      if (!issued.scopeEpoch) return false;
      return mutate(draft => {
        if (!draft.usedPairings.some(row => row.hash === codeHash && row.deviceId === receipt.deviceId && row.expiresAt > now())) return false;
        draft.devices = draft.devices.filter(device => device.id !== receipt.deviceId);
        return true;
      });
    },
    async revokeOwnScopedDevice(secret) {
      if (!deviceRecord(secret)?.scopeEpoch) return false;
      return mutate(draft => {
        const actor = identify(secret, draft);
        if (actor?.role !== 'device') return false;
        const index = draft.devices.findIndex(device => device.id === actor.id && device.scopeEpoch);
        if (index < 0) return false;
        draft.devices.splice(index, 1);
        return true;
      });
    },
    revokeDevice(adminSecret, deviceId) {
      return mutate((draft) => {
        requireAdmin(adminSecret, draft);
        const count = draft.devices.length;
        draft.devices = draft.devices.filter((d) => d.id !== deviceId);
        return draft.devices.length !== count;
      });
    },
    rotateAdministrator(adminSecret, tokenFile) {
      return mutate(async (draft) => {
        requireAdmin(adminSecret, draft);
        const output = await tokenOutput(tokenFile, ctx.root);
        const secret = token('admin');
        await writeExclusive(output, secret + '\n');
        draft.administrator = { ...draft.administrator, id: randomUUID(), tokenHash: hash(secret), createdAt: now() };
        return { administratorId: draft.administrator.id };
      });
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = tail.then(async () => { closed = true; await ctx.release(); });
      }
      return closePromise;
    },
  };
}
