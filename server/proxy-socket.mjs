// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';

export const proxySocketPath = '/run/nostalgex-proxy/api.sock';

async function removeStaleSocket(path) {
  const current = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!current) return;
  if (!current.isSocket()) throw new Error('Invalid proxy socket');

  const client = createConnection(path);
  client.setTimeout(1000, () => client.destroy(new Error('Proxy socket probe timed out')));
  try {
    await once(client, 'connect');
    throw new Error('Proxy socket already in use');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code !== 'ECONNREFUSED') throw error;
  } finally {
    client.destroy();
  }
  const stale = await lstat(path);
  if (stale.dev !== current.dev || stale.ino !== current.ino) throw new Error('Proxy socket changed');
  await unlink(path);
}

export async function listenOnProxySocket(server, path = proxySocketPath) {
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.gid !== process.getgid()
      || (directory.mode & 0o777) !== 0o750) throw new Error('Invalid proxy socket directory');
  // Killed containers leave a socket file in the named volume. Keep a live
  // listener or an unexpected file intact.
  await removeStaleSocket(path);
  server.listen(path);
  await once(server, 'listening');
  await chmod(path, 0o660);
}
