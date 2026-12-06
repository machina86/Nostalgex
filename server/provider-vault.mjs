// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Internal single-backend provider-secret storage. Never serialize to clients.
import { randomBytes, randomUUID, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { constants, renameSync } from 'node:fs';
import { open, mkdir, realpath, rename, link, unlink } from 'node:fs/promises';
import { join, dirname, basename, resolve } from 'node:path';
import { loadIdentity } from './identity.mjs';
import { transportAllowed, validateAccessGrant } from './access-policy.mjs';

export class ProviderVaultError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new ProviderVaultError(code); };
const keys = (v, expected) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === expected;
const stamp = (v) => Number.isSafeInteger(v) && v >= 0;
const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const limit = 64 * 1024;
async function syncDirectory(path) { const h = await open(path, 'r'); try { await h.sync(); } finally { await h.close(); } }
async function exclusive(file, bytes) {
  const h = await open(file, 'wx', 0o600);
  try { await h.writeFile(bytes); await h.sync(); } finally { await h.close(); }
  await syncDirectory(dirname(file));
}
async function privateRead(file, maximum) {
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await h.stat();
    if (!s.isFile() || s.size > maximum || s.nlink !== 1 || s.uid !== process.getuid() || (s.mode & 0o077) !== 0) fail('invalid_provider_vault');
    const bytes = await h.readFile();
    if (bytes.length > maximum) fail('invalid_provider_vault');
    return bytes;
  } finally { await h.close(); }
}
async function context(directory) {
  if (process.platform !== 'linux') fail('linux_storage_required');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory), lock = createServer((socket) => socket.destroy());
  let healthy = false;
  lock.on('error', () => { healthy = false; });
  lock.listen('\0nostalgex-provider-vault-' + createHash('sha256').update(root).digest('hex'));
  try { await once(lock, 'listening'); } catch { fail('provider_vault_in_use'); }
  healthy = true; lock.unref();
  const release = () => new Promise((done) => lock.close(() => { healthy = false; done(); }));
  try { return { root, file: join(root, 'provider-vault.json'), serverId: await loadIdentity(root), healthy: () => healthy, release }; }
  catch (error) { await release(); throw error; }
}
async function keyPath(file, root) {
  const path = resolve(file), result = join(await realpath(dirname(path)), basename(path));
  if (result === root || result.startsWith(root + '/')) fail('separate_provider_key_required');
  return result;
}
function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) fail('invalid_provider_vault');
  const bytes = Buffer.from(value, 'base64url');
  if ((length !== undefined && bytes.length !== length) || bytes.toString('base64url') !== value) fail('invalid_provider_vault');
  return bytes;
}
function profileSnapshot(input) {
  try {
    if (!keys(input, 'accountToken,allowLanHttp,clientId,grant,serverUrl,verifiedAt,verifiedUntil')) fail('invalid_provider_profile');
    const grant = validateAccessGrant(input.grant), target = new URL(input.serverUrl);
    if (grant.providerKind !== 'plex' || typeof input.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.clientId)
        || typeof input.accountToken !== 'string' || !/^[^\x00-\x20\x7f]{1,8192}$/.test(input.accountToken)
        || typeof input.allowLanHttp !== 'boolean' || !['http:', 'https:'].includes(target.protocol) || target.username || target.password
        || target.pathname !== '/' || target.search || target.hash
        || (target.protocol === 'http:' && !transportAllowed({ allowLanHttp: input.allowLanHttp, remoteAddress: target.hostname.replace(/^\[|\]$/g, '') }))
        || !stamp(input.verifiedAt) || !stamp(input.verifiedUntil) || input.verifiedUntil <= input.verifiedAt || input.verifiedUntil - input.verifiedAt > 300) fail('invalid_provider_profile');
    return Object.freeze({ grant, serverUrl: target.origin, clientId: input.clientId, accountToken: input.accountToken,
      allowLanHttp: input.allowLanHttp, verifiedAt: input.verifiedAt, verifiedUntil: input.verifiedUntil });
  } catch { fail('invalid_provider_profile'); }
}
function aad(ctx, purpose) { return Buffer.from('nostalgex/' + purpose + '/v1/' + ctx.serverId); }
function seal(ctx, key, state, purpose) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(aad(ctx, purpose));
  const plaintext = Buffer.from(JSON.stringify(state));
  try {
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { schemaVersion: 1, serverId: ctx.serverId, iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') };
  } finally { plaintext.fill(0); }
}
function unseal(ctx, key, envelope, purpose) {
  if (!keys(envelope, 'ciphertext,iv,schemaVersion,serverId,tag') || envelope.schemaVersion !== 1 || envelope.serverId !== ctx.serverId) fail('invalid_provider_vault');
  const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, 12));
  decipher.setAAD(aad(ctx, purpose)); decipher.setAuthTag(decode(envelope.tag, 16));
  const plaintext = Buffer.concat([decipher.update(decode(envelope.ciphertext)), decipher.final()]);
  try {
    return JSON.parse(plaintext.toString('utf8'));
  } finally { plaintext.fill(0); }
}
async function save(ctx, key, profile, generation, initial = false) {
  const text = JSON.stringify(seal(ctx, key, { generation, profile }, 'provider-vault')) + '\n';
  if (Buffer.byteLength(text) > limit) fail('provider_vault_capacity');
  const temporary = join(ctx.root, '.provider-vault-' + randomUUID() + '.tmp');
  try {
    await exclusive(temporary, text);
    if (initial) await link(temporary, ctx.file); else await rename(temporary, ctx.file);
    await syncDirectory(ctx.root);
  } finally { await unlink(temporary).catch(() => {}); }
}

// Explicit local initialization only. Never regenerate a key for existing state.
export async function initializeProviderVault({ dataDirectory, keyFile }) {
  const ctx = await context(dataDirectory); let key;
  try {
    try { const h = await open(ctx.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); await h.close(); fail('provider_vault_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const output = await keyPath(keyFile, ctx.root); key = randomBytes(32);
    await exclusive(output, key.toString('base64url') + '\n');
    await save(ctx, key, null, randomUUID(), true);
  } catch (error) {
    if (error instanceof ProviderVaultError) throw error;
    fail('provider_vault_initialization_failed');
  } finally { key?.fill(0); await ctx.release(); }
}

export async function openProviderVault({ dataDirectory, keyFile, now = () => Math.floor(Date.now() / 1000) }) {
  const ctx = await context(dataDirectory); let key, state;
  try {
    key = decode((await privateRead(await keyPath(keyFile, ctx.root), 128)).toString('utf8').trim(), 32);
    const saved = unseal(ctx, key, JSON.parse((await privateRead(ctx.file, limit)).toString('utf8')), 'provider-vault');
    if (!keys(saved, 'generation,profile') || !uuid(saved.generation)) fail('invalid_provider_vault');
    state = { generation: saved.generation, profile: saved.profile === null ? null : profileSnapshot(saved.profile) };
  } catch { key?.fill(0); await ctx.release(); fail('invalid_provider_vault'); }
  let confirmed = false, failed = false, closing = false, closed = false, writing = false, tail = Promise.resolve(), closePromise;
  const available = () => !failed && !closing && !closed && ctx.healthy();
  const authorized = (check, phase) => { try { return typeof check === 'function' && check(phase) === true; } catch { return false; } };
  let lineupStorageOpened = false;
  function openLineupStorage() {
    if (lineupStorageOpened || !available()) fail('provider_vault_unavailable');
    lineupStorageOpened = true;
    const file = join(ctx.root, 'canonical-lineup.json'), maximum = 128 * 1024;
    return {
      async read() {
        if (!available()) fail('provider_vault_unavailable');
        let bytes;
        try { bytes = await privateRead(file, maximum); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        const saved = unseal(ctx, key, JSON.parse(bytes.toString('utf8')), 'canonical-lineup');
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) fail('invalid_provider_vault');
        return saved;
      },
      async write(next, beforePublication, afterPublication) {
        if (!available()) fail('provider_vault_unavailable');
        const text = JSON.stringify(seal(ctx, key, next, 'canonical-lineup')) + '\n';
        if (Buffer.byteLength(text) > maximum) fail('provider_vault_capacity');
        const temporary = join(ctx.root, '.canonical-lineup-' + randomUUID() + '.tmp');
        try {
          await exclusive(temporary, text);
          if (!available()) fail('provider_vault_unavailable');
          beforePublication();
          // No asynchronous gap between revocable authority and publication.
          renameSync(temporary, file);
          afterPublication();
          await syncDirectory(ctx.root);
        } finally { await unlink(temporary).catch(() => {}); }
      },
    };
  }
  function mutate(profile, authorize) {
    if (!available()) return Promise.reject(new ProviderVaultError('provider_vault_unavailable'));
    const operation = tail.then(async () => {
      if (failed || closed || !ctx.healthy()) fail('provider_vault_unavailable');
      if (!authorized(authorize, 'before')) fail('provider_authorization_changed');
      if (profile && (profile.verifiedAt > now() || profile.verifiedUntil <= now())) fail('invalid_provider_profile');
      const generation = randomUUID(); writing = true;
      try {
        await save(ctx, key, profile, generation);
        if (!authorized(authorize, 'after') || (profile && profile.verifiedUntil <= now())) { failed = true; fail('provider_authorization_changed'); }
        state = { profile, generation }; confirmed = true;
        return { generation }; // No provider token in mutation result.
      } catch (error) { failed = true; if (error instanceof ProviderVaultError) throw error; fail('provider_vault_persistence_failed'); }
      finally { writing = false; }
    });
    tail = operation.catch(() => {}); return operation;
  }
  return {
    openLineupStorage,
    rokuHttpTicketKey() {
      if (!available()) fail('provider_vault_unavailable');
      return createHmac('sha256', key).update('nostalgex-roku-http-ticket-v1').digest();
    },
    isAvailable() { return available(); },
    isGeneration(generation) { return available() && state.generation === generation; },
    invalidateVerification(generation) { if (available() && state.generation === generation) confirmed = false; },
    status() { return { available: available(), configured: available() && !writing && state.profile !== null,
      verificationRequired: !available() || !confirmed || writing || !state.profile || state.profile.verifiedAt > now() || state.profile.verifiedUntil <= now() }; },
    // Trusted headless consumer only; never route this object to a browser/TV.
    getVerifiedProfile() {
      if (!available() || !confirmed || writing || !state.profile || state.profile.verifiedAt > now() || state.profile.verifiedUntil <= now()) return null;
      return Object.freeze({ generation: state.generation, ...profileSnapshot(state.profile) });
    },
    // Stale secrets may only feed a trusted revalidation worker, never an index.
    readForRevalidation() {
      if (!available() || writing || !state.profile) return null;
      return Object.freeze({ generation: state.generation, ...profileSnapshot(state.profile) });
    },
    saveVerifiedProfile(profile, { authorize } = {}) { return mutate(profileSnapshot(profile), authorize); },
    clear({ authorize } = {}) { return mutate(null, authorize); },
    close() {
      if (!closePromise) { closing = true; closePromise = tail.then(async () => { closed = true; state = null; key.fill(0); await ctx.release(); }); }
      return closePromise;
    },
  };
}
