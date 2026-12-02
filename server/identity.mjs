// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomUUID } from 'node:crypto';
import { mkdir, open, link, unlink, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function readIdentity(file) {
  if ((await stat(file)).size > 4096) throw new Error('Invalid server identity');
  const value = JSON.parse(await readFile(file, 'utf8'));
  if (value?.schemaVersion !== 1 || typeof value.serverId !== 'string' || !UUID.test(value.serverId)) {
    throw new Error('Invalid server identity');
  }
  return value.serverId;
}

// Publish a complete, synced file without replacing another process's identity.
// A damaged or newer identity fails startup instead of silently unpairing devices.
export async function loadIdentity(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'identity.json');
  try { return await readIdentity(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = randomUUID();
  const temporary = join(directory, `.identity-${id}.tmp`);
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ schemaVersion: 1, serverId: id }) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    try { await link(temporary, file); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const folder = await open(directory, 'r');
    try { await folder.sync(); } finally { await folder.close(); }
    return await readIdentity(file);
  } finally { await unlink(temporary).catch(() => {}); }
}
