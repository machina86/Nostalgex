// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { request } from 'node:https';
import { isIPv4 } from 'node:net';
import { Readable } from 'node:stream';

function plexLanAddress(target) {
  if (target.protocol !== 'https:' || target.username || target.password) return;
  const match = /^((?:[0-9]{1,3}-){3}[0-9]{1,3})\.[a-f0-9]{32}\.plex\.direct$/.exec(target.hostname);
  if (!match) return;
  const address = match[1].replaceAll('-', '.');
  if (!isIPv4(address)) return;
  const [first, second] = address.split('.').map(Number);
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)) return address;
}

export function createPlexFetch({ fetch = globalThis.fetch, requestHttps = request } = {}) {
  return async function plexFetch(url, options) {
    try {
      return await fetch(url, options);
    } catch (error) {
      // The caller supplies fixed or verified Plex resource URLs. Plex encodes
      // the LAN IPv4 address in its TLS hostname, which some resolvers block.
      if (!['ENOTFOUND', 'EAI_AGAIN'].includes(error?.cause?.code) ||
          options.method !== 'GET' || options.signal?.aborted) throw error;
      const target = new URL(url);
      const address = plexLanAddress(target);
      if (!address) throw error;
      return new Promise((resolve, reject) => {
        const req = requestHttps(target, {
          method: options.method, headers: { ...options.headers, 'Accept-Encoding': 'identity' }, signal: options.signal,
          agent: false, rejectUnauthorized: true,
          // Change only the socket address. HTTPS still uses the URL's hostname
          // for the Host header, SNI and certificate verification.
          lookup(_hostname, { all }, callback) {
            if (all) callback(null, [{ address, family: 4 }]);
            else callback(null, address, 4);
          },
        }, (incoming) => {
          const status = incoming.statusCode;
          if (status < 200 || status >= 600 || (status >= 300 && status < 400)) {
            incoming.destroy();
            reject(new TypeError('Unexpected Plex response status'));
            return;
          }
          const bodyless = status === 204 || status === 205;
          if (bodyless) incoming.resume();
          resolve(new Response(bodyless ? null : Readable.toWeb(incoming), { status, headers: incoming.headers }));
        });
        req.once('error', (cause) => reject(new TypeError('Plex HTTPS request failed', { cause })));
        req.end();
      });
    }
  };
}
