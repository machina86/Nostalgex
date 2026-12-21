// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./channel-schedule-worker.mjs', import.meta.url));
const maxBytes = 24 * 1024 * 1024;
const sameLineup = (a, b) => !!a && !!b && a.configRevision === b.configRevision && a.scopeEpoch === b.scopeEpoch;
const sameInput = (a, b) => sameLineup(a, b) && a.indexGeneration === b.indexGeneration;

async function pack(draft, nowMs, history, items, signal) {
  const child = spawn(process.execPath, ['--max-old-space-size=384', worker], {
    env: { TZ: draft.lineup.schedule.timezone }, stdio: ['pipe', 'pipe', 'ignore'], signal,
  });
  const stopped = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('schedule_worker_failed')));
  });
  async function* input() {
    yield JSON.stringify({ lineup: draft.lineup, providerKind: draft.providerKind, nowMs, history }) + '\n';
    for await (const item of items) yield JSON.stringify(item) + '\n';
  }
  async function output() {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('schedule_capacity');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  try {
    const [, result] = await Promise.all([pipeline(Readable.from(input()), child.stdin), output(), stopped]);
    return result;
  } catch (error) {
    child.kill();
    await stopped.catch(() => {});
    throw error;
  }
}

export async function openChannelSchedule({ dataDirectory, canonical, libraryIndex, now = Date.now }) {
  const target = join(dataDirectory, 'channel-schedule.json');
  const scratch = join(dataDirectory, '.channel-schedule.pending');
  const shutdown = new AbortController();
  let saved, operation, active, pending = false, failedInput, retryAt = 0, storageFailed = false;
  await unlink(scratch).catch(error => { if (error.code !== 'ENOENT') throw error; });
  let candidate;
  try {
    candidate = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await candidate.stat();
    if (info.isFile() && info.size <= maxBytes && info.nlink === 1 && info.uid === process.getuid() && !(info.mode & 0o077)) {
      const parsed = JSON.parse(await candidate.readFile('utf8'));
      if (parsed.version === 5 && typeof parsed.generation === 'string' && Array.isArray(parsed.channels) &&
          Number.isSafeInteger(parsed.from) && Number.isSafeInteger(parsed.until) &&
          Number.isSafeInteger(parsed.windowUntil) && parsed.windowUntil > parsed.until &&
          Array.isArray(parsed.dayKeys) && parsed.dayKeys.length === 3 && parsed.dayKeys.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day)) &&
          parsed.manifests && parsed.limitations) saved = parsed;
    }
  } catch { /* A missing or unreadable cache can be regenerated from the verified index. */ }
  finally { await candidate?.close(); }

  function currentInput() {
    try {
      const scope = canonical.base();
      const indexGeneration = libraryIndex.generation(scope);
      return indexGeneration ? { ...scope, indexGeneration } : null;
    } catch { return null; }
  }
  const coversNow = () => saved && now() >= saved.from && now() < saved.until;

  async function build(input) {
    let file, installed = false;
    try {
      const verified = canonical.getVerifiedLineup();
      if (!verified || !sameInput(currentInput(), input)) return;
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(60000)]);
      // A new index supplies future programming. Only an explicit lineup or scope change replaces it.
      const history = sameLineup(saved, input) ? { channels: saved.channels, manifests: saved.manifests } : null;
      const result = await pack(verified.draft, now(), history, libraryIndex.readItems(input, { includeCollections: true }), signal);
      const next = { version: 5, generation: randomUUID(), ...input, ...result };
      const text = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(text) > maxBytes) throw new Error('schedule_capacity');
      file = await open(scratch, 'wx', 0o600);
      await file.writeFile(text); await file.sync(); await file.close(); file = undefined;
      if (!sameInput(currentInput(), input) || signal.aborted) return;
      renameSync(scratch, target); installed = true;
      const directory = await open(dataDirectory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
      saved = next;
      failedInput = undefined;
    } catch {
      if (installed) storageFailed = true;
      else { failedInput = input; retryAt = performance.now() + 60000; }
    } finally {
      await file?.close().catch(() => {});
      await unlink(scratch).catch(error => { if (error.code !== 'ENOENT') storageFailed = true; });
    }
  }

  function update() {
    if (shutdown.signal.aborted || storageFailed) return;
    const input = currentInput();
    if (!input || (sameInput(saved, input) && coversNow())) return;
    if (operation) {
      if (!sameInput(active, input)) pending = true;
      return operation;
    }
    if (sameInput(failedInput, input) && performance.now() < retryAt) return;
    active = input;
    operation = build(input).finally(() => {
      active = operation = undefined;
      if (pending) { pending = false; update(); }
    });
    return operation;
  }

  return { update,
    openWindow(fromSec, toSec) {
      const snapshot = saved;
      const scope = currentInput();
      const isCurrent = () => !shutdown.signal.aborted && !storageFailed && snapshot === saved &&
        coversNow() && sameInput(snapshot, currentInput());
      if (!isCurrent() || fromSec * 1000 < snapshot.from || toSec * 1000 > snapshot.windowUntil) return null;
      return { generation: snapshot.generation, scope, isCurrent, validUntil: snapshot.until / 1000,
        *airings(channelIds) {
          const unavailable = new Set(snapshot.unavailable);
          for (const channel of snapshot.channels) {
            if (channelIds && !channelIds.has(channel.id)) continue;
            // Include the prior day's tail to preserve an airing across midnight.
            for (const day of snapshot.dayKeys) {
              const { blocks } = JSON.parse(snapshot.manifests[`plex90_manifest_canonical_${channel.id}_${day}`]);
              for (const { ratingKey, startSec, endSec } of blocks) {
                if (endSec > fromSec && startSec < toSec && !unavailable.has(ratingKey)) yield { channel, ratingKey, startSec, endSec };
              }
            }
          }
        },
      };
    },
    status() {
      const input = currentInput();
      if (storageFailed) return { state: 'storage_unavailable' };
      if (!input) return { state: 'index_required' };
      if (sameInput(saved, input) && coversNow()) return { state: 'prepared', channels: saved.channels.length, limitations: saved.limitations };
      if (sameInput(active, input)) return { state: 'building' };
      return { state: sameInput(failedInput, input) ? 'schedule_failed' : 'pending' };
    },
    async close() { shutdown.abort(); await operation; },
  };
}
