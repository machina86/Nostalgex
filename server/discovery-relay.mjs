// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';
import { transportAllowed } from './access-policy.mjs';
import { listenForRokuDiscovery } from './roku-discovery.mjs';

export function readDiscoveryStatus(origin, { fetchStatus = fetch, now = () => performance.now() } = {}) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== 'http:' || !isIPv4(url.hostname) ||
      url.hostname.startsWith('127.') || !transportAllowed({ remoteAddress: url.hostname, allowLanHttp: true })) {
    throw new Error('Invalid discovery origin');
  }
  const endpoint = new URL('/api/v1/status', url);
  let cached, validUntil = 0, pending;
  async function load() {
    const response = await fetchStatus(endpoint, {
      redirect: 'error', signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return;
    const status = await response.json();
    const { id, name } = status?.server ?? {};
    if (status?.service !== 'nostalgex' || status.apiVersion !== 1 ||
        !Array.isArray(status.capabilities) || !status.capabilities.includes('roku_http_pairing') ||
        typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ||
        typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)) return;
    return { origin, id, name, ready: status.pairing?.available === true };
  }
  // Only check on demand. A burst of Roku search packets shares one status
  // lookup, including during a backend restart.
  return () => {
    if (now() < validUntil) return cached;
    pending ??= load().catch(() => undefined).then(description => {
      cached = description;
      validUntil = now() + 5000;
      pending = undefined;
      return description;
    });
    return pending;
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.env.NOSTALGEX_ROKU_DISCOVERY !== 'on') throw new Error('Invalid discovery flag');
    const describe = readDiscoveryStatus(process.env.NOSTALGEX_ROKU_DISCOVERY_ORIGIN);
    const listener = await listenForRokuDiscovery({ describe });
    console.log('Nostalgex Roku discovery listening on UDP 8328.');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void listener.close());
  } catch {
    console.error('Nostalgex Roku discovery could not start. Check the LAN origin and availability of UDP 8328.');
    process.exitCode = 1;
  }
}
