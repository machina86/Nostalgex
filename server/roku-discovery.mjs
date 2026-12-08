// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createSocket } from 'node:dgram';
import { transportAllowed } from './access-policy.mjs';

export const rokuDiscoveryPort = 8328;
const requestPattern = /^NOSTALGEX-DISCOVER\/1 ([0-9a-f]{32})$/;

export function openRokuDiscovery({ origin, id, name, ready, port }) {
  return listenForRokuDiscovery({ port, describe() {
    let available = false;
    try { available = ready(); } catch { /* Advertise the server while storage recovers. */ }
    return { origin, id, name, ready: available };
  } });
}

export async function listenForRokuDiscovery({ describe, port = rokuDiscoveryPort }) {
  const socket = createSocket('udp4');
  let windowStart = performance.now(), replies = 0;
  socket.on('message', async (packet, peer) => {
    if (packet.length !== 53 || peer.port < 1 || !transportAllowed({ remoteAddress: peer.address, allowLanHttp: true })) return;
    const nonce = requestPattern.exec(packet.toString('latin1'))?.[1];
    if (!nonce) return;
    const now = performance.now();
    if (now - windowStart >= 1000) {
      windowStart = now;
      replies = 0;
    }
    if (replies >= 16) return;
    replies++;
    try {
      const description = await describe();
      if (!description) return;
      const response = JSON.stringify({ service: 'nostalgex', apiVersion: 1, nonce, ...description });
      socket.send(response, peer.port, peer.address, () => {});
    } catch { /* The status source or the optional listener is unavailable. */ }
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, '0.0.0.0', () => { socket.off('error', reject); resolve(); });
  });
  socket.on('error', () => {}); // Discovery is optional after startup. Manual entry remains available.
  return {
    port: socket.address().port,
    close: () => new Promise(resolve => socket.close(resolve)),
  };
}
