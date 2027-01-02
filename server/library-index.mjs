// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const maxBytes = 128 * 1024 * 1024;
const maxItems = 100000;
const maxCollectionRecords = 6000, maxChildKeys = 100000;
const maxAge = 24 * 60 * 60_000;
const sameScope = (a, b) => a?.scopeEpoch === b?.scopeEpoch && a?.configRevision === b?.configRevision;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };

async function openIndexFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) fail('index_storage_unavailable');
    return { file, size: stat.size };
  } catch (error) { await file.close(); throw error; }
}

async function readManifest(path) {
  const { file, size } = await openIndexFile(path);
  try {
    const first = Buffer.alloc(Math.min(size, 1024)), last = Buffer.alloc(first.length);
    await file.read(first, 0, first.length, 0);
    await file.read(last, 0, last.length, size - last.length);
    const header = JSON.parse(first.toString('utf8').split('\n')[0]);
    const end = last.toString('utf8').split('\n');
    const footer = JSON.parse(end.at(-2));
    if (end.at(-1) !== '' || header.version !== 2 || !uuid.test(header.generation) || !uuid.test(header.configRevision) ||
        !uuid.test(header.scopeEpoch) || footer.generation !== header.generation || !Number.isSafeInteger(footer.items) ||
        footer.items < 0 || footer.items > maxItems || !Number.isSafeInteger(footer.collectionRecords) ||
        footer.collectionRecords < 0 || footer.collectionRecords > maxCollectionRecords ||
        !Number.isSafeInteger(footer.completedAt) || footer.completedAt < 0) fail('index_storage_unavailable');
    return { version: header.version, sourceCodecs: header.sourceCodecs === true,
      configRevision: header.configRevision, scopeEpoch: header.scopeEpoch, generation: header.generation,
      items: footer.items, collectionRecords: footer.collectionRecords, completedAt: footer.completedAt };
  } finally { await file.close(); }
}

export async function openLibraryIndex({ dataDirectory, canonical, scan, onAccessFailure = () => {}, onReady = () => {}, now = Date.now }) {
  const path = join(dataDirectory, 'library-index.ndjson'), temporary = join(dataDirectory, '.library-index.pending');
  let manifest, operation, activeScope, pending = false, closed = false, storageFailed = false, retryAt = 0, failedScope;
  await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  try { manifest = await readManifest(path); }
  catch (error) { if (error.code !== 'ENOENT') failedScope = null; }
  const shutdown = new AbortController();
  const indexScope = scope => canonical.indexBase?.() ?? scope;

  async function build(verified) {
    const scope = { configRevision: verified.configRevision, scopeEpoch: verified.scopeEpoch };
    const header = { version: 2, sourceCodecs: true, ...indexScope(scope), generation: randomUUID() };
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(30 * 60_000)]);
    let items = 0, collectionRecords = 0, childKeys = 0, bytes = 0, file, installed = false;
    async function check() {
      const deadline = performance.now() + 30000;
      while (true) {
        signal.throwIfAborted();
        if (!sameScope(canonical.base(), scope)) fail('index_scope_changed');
        if (canonical.isVerifiedLineup(scope)) {
          if (!canonical.isVerifiedLineup(scope, verified.consent.sources)) fail('index_route_changed');
          return;
        }
        if (performance.now() >= deadline) fail('index_scope_unavailable');
        await delay(250, undefined, { signal });
      }
    }
    async function write(rows) {
      if (!rows.length) return;
      const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) fail('index_capacity');
      await file.writeFile(text);
    }
    try {
      file = await open(temporary, 'wx', 0o600);
      await write([header]);
      await scan(verified, { check, signal, async append(rows) {
        await check();
        for (const row of rows) {
          if (row.recordType === 'collection') { collectionRecords++; childKeys += row.childKeys.length; }
          else items++;
        }
        if (items > maxItems || collectionRecords > maxCollectionRecords || childKeys > maxChildKeys) fail('index_capacity');
        await write(rows);
      } });
      const footer = { generation: header.generation, items, collectionRecords, completedAt: now() };
      await write([footer]);
      await file.sync();
      await file.close(); file = undefined;
      await check();
      // Couple the final scope check and publication without an async gap.
      if (!canonical.isVerifiedLineup(scope, verified.consent.sources) || signal.aborted) fail('index_scope_changed');
      renameSync(temporary, path); installed = true;
      const directory = await open(dataDirectory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
      manifest = { ...header, ...footer };
      failedScope = undefined;
      onReady();
    } catch (error) {
      if (installed) storageFailed = true;
      if (!closed && error.code !== 'index_scope_changed') {
        failedScope = scope; retryAt = performance.now() + 60000;
        if (['provider_auth_failed', 'provider_access_denied'].includes(error.code) && canonical.isVerifiedLineup(scope)) onAccessFailure();
      }
    } finally {
      await file?.close().catch(() => {});
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') storageFailed = true; });
    }
  }

  function update() {
    if (closed || storageFailed) return;
    const verified = canonical.getVerifiedLineup();
    if (!verified) return;
    // Pre-codec indexes still serve the guide until a replacement is ready.
    // Mark the scan rather than checking rows, since Plex may omit both codecs.
    if (manifest?.sourceCodecs && sameScope(manifest, indexScope(verified)) &&
        now() >= manifest.completedAt && now() - manifest.completedAt < maxAge) return;
    if (operation) {
      if (!sameScope(activeScope, verified)) pending = true;
      return operation;
    }
    if (sameScope(failedScope, verified) && performance.now() < retryAt) return;
    activeScope = { configRevision: verified.configRevision, scopeEpoch: verified.scopeEpoch };
    operation = build(verified).finally(() => {
      activeScope = operation = undefined;
      if (pending) { pending = false; update(); }
    });
    return operation;
  }

  return { update,
    generation(scope) {
      return !closed && !storageFailed && canonical.isVerifiedLineup(scope) && sameScope(manifest, indexScope(scope)) ? manifest.generation : null;
    },
    status() {
      const base = canonical.base();
      if (storageFailed) return { state: 'storage_unavailable' };
      if (!canonical.isVerifiedLineup(base)) return { state: 'verification_required' };
      if (sameScope(activeScope, base)) return { state: 'indexing' };
      if (sameScope(manifest, indexScope(base))) return { state: 'ready', items: manifest.items, indexedAt: manifest.completedAt };
      return { state: sameScope(failedScope, base) || failedScope === null ? 'index_failed' : 'pending' };
    },
    // A scheduler must consume the full stream before it publishes derived output.
    async *readItems(scope, { includeCollections = false } = {}) {
      const generation = manifest?.generation;
      const expectedIndex = indexScope(scope);
      const check = () => {
        if (closed || storageFailed || !manifest || manifest.generation !== generation || !sameScope(manifest, expectedIndex) ||
            !canonical.isVerifiedLineup(scope)) fail('index_scope_unavailable');
      };
      check();
      const verified = canonical.getVerifiedLineup();
      const grants = new Map(verified.consent.sources.map(({ grant }) => [grant.providerServerId, grant]));
      const collections = new Set((verified.draft?.lineup.collections ?? []).map(row => JSON.stringify([row.providerServerId, row.collectionId])));
      const { file } = await openIndexFile(path);
      const input = file.createReadStream({ autoClose: false });
      const lines = createInterface({ input, crlfDelay: Infinity });
      let rowIndex = 0, items = 0, collectionRecords = 0, childKeys = 0, complete = false;
      try {
        for await (const line of lines) {
          check();
          if (line.length > 16000 || complete) fail('index_storage_unavailable');
          const row = JSON.parse(line);
          if (rowIndex++ === 0) {
            if (row.generation !== generation || !sameScope(row, expectedIndex)) fail('index_scope_changed');
          } else if (Object.hasOwn(row, 'completedAt')) {
            if (row.generation !== generation || row.items !== items || row.items !== manifest.items ||
                row.collectionRecords !== collectionRecords || row.collectionRecords !== manifest.collectionRecords) fail('index_storage_unavailable');
            complete = true;
          } else {
            const grant = grants.get(row.providerServerId);
            if (!grant || row.providerKind !== grant.providerKind || !grant.libraryIds.includes(row.libraryId)) fail('index_scope_unavailable');
            if (row.recordType === 'collection') {
              if (!collections.has(JSON.stringify([row.providerServerId, row.collectionId])) || !Array.isArray(row.childKeys) ||
                  row.childKeys.length > 50 || row.childKeys.some(key => typeof key !== 'string' || !/^\d{1,24}$/.test(key))) fail('index_scope_unavailable');
              childKeys += row.childKeys.length;
              if (++collectionRecords > maxCollectionRecords || childKeys > maxChildKeys) fail('index_storage_unavailable');
              if (!includeCollections) continue;
            } else if (++items > maxItems) fail('index_storage_unavailable');
            yield row;
          }
        }
        check();
        if (!complete || manifest.generation !== generation) fail('index_scope_changed');
      } finally { lines.close(); input.destroy(); await file.close(); }
    },
    async close() { closed = true; shutdown.abort(); await operation; },
  };
}
