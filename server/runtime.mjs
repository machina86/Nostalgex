// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Provider-independent runtime. Never bootstrap credentials from a network call.
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createStatusServer } from './server.mjs';
import { createIngressPolicy } from './ingress.mjs';
import { openCredentialStore } from './credentials.mjs';
import { createAdminSessions } from './admin-sessions.mjs';
import { createAdminSessionHandler } from './admin-session-http.mjs';

function flag(value = 'off') {
  if (!['on', 'off'].includes(value)) throw new Error('Invalid runtime flag');
  return value === 'on';
}
function list(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid ingress configuration');
  return JSON.parse(value);
}

// Validate all enabled ingress settings before opening stores or creating state.
export function readRuntimeConfiguration(env = process.env) {
  if (env.NOSTALGEX_SERVER_MODE !== 'on') throw new Error('Server Mode is disabled');
  const dataDirectory = env.NOSTALGEX_SERVER_DATA_DIR || '/data';
  const name = env.NOSTALGEX_SERVER_NAME || 'Nostalgex Server';
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)
      || typeof dataDirectory !== 'string') throw new Error('Invalid runtime configuration');
  let ingress = null;
  if (flag(env.NOSTALGEX_ADMIN_MODE)) {
    const origins = list(env.NOSTALGEX_SERVER_ORIGINS);
    const trustedProxyAddresses = list(env.NOSTALGEX_TRUSTED_PROXY_ADDRESSES || '[]');
    const allowLanHttp = flag(env.NOSTALGEX_ALLOW_LAN_HTTP);
    ingress = createIngressPolicy({ origins, trustedProxyAddresses, allowLanHttp });
    // This process serves HTTP only. HTTPS must be attested by an explicitly
    // trusted TLS terminator, never an arbitrary forwarded header or downgrade.
    if (origins.some((value) => value.startsWith('http:')) && !allowLanHttp) throw new Error('LAN HTTP opt-in required');
    if (origins.some((value) => value.startsWith('https:')) && !trustedProxyAddresses.length) throw new Error('TLS ingress required');
  }
  return { dataDirectory, name, ingress };
}

export async function createServerRuntime({ env = process.env } = {}) {
  const config = readRuntimeConfiguration(env);
  let credentials, sessions, server, closePromise, closing = false;
  const pending = new Set();
  try {
    let handler;
    if (config.ingress) {
      // Missing identity/credentials must not become fresh remote setup state.
      for (const file of ['identity.json', 'credentials.json']) {
        const info = await lstat(join(config.dataDirectory, file));
        if (!info.isFile()) throw new Error('Local administrator provisioning required');
      }
      credentials = await openCredentialStore({ dataDirectory: config.dataDirectory });
      sessions = createAdminSessions({ credentials });
      const sessionHandler = createAdminSessionHandler({ ingress: config.ingress, sessions });
      handler = (request, response) => {
        if (closing) {
          response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
          response.end('{"error":{"code":"server_unavailable"}}\n');
          return true;
        }
        const operation = sessionHandler(request, response);
        pending.add(operation);
        operation.then(() => pending.delete(operation), () => pending.delete(operation));
        return operation;
      };
    }
    server = await createStatusServer({ dataDirectory: config.dataDirectory, name: config.name, handler });
    return Object.freeze({
      server,
      close() {
        if (!closePromise) {
          closing = true;
          sessions?.close(); // Invalidate before draining login bodies.
          closePromise = (async () => {
            const timer = setTimeout(() => server.closeAllConnections(), 5000);
            timer.unref();
            try {
              await new Promise((resolve, reject) => server.close((error) => {
                if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve();
              }));
              await Promise.allSettled([...pending]);
            } finally { clearTimeout(timer); await credentials?.close(); }
          })();
        }
        return closePromise;
      },
    });
  } catch (error) {
    sessions?.close();
    await credentials?.close();
    throw error;
  }
}
