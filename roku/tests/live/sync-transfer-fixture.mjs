#!/usr/bin/env node
// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Serves only synthetic transfers. No real credential is expected or logged.
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const fixtureBearer = 'Bearer nx-transfer-fixture-bearer';
const fixtureHeader = 'nx-transfer-fixture-plex';
const fixtureProof = 'nx-transfer-fixture-proof';
const probePath = /^\/probe\/(same|cross|down)-(307|308)$/;
const sinkPath = /^\/sink\/(same|cross|down)-(307|308)$/;
const allowedHost = /^[A-Za-z0-9.-]{1,253}$/;

export async function openTransferFixture({ key, cert, host = 'localhost', alternateHost = host, address = '127.0.0.1', onObservation = () => {} }) {
  if (!allowedHost.test(host) || !allowedHost.test(alternateHost)) throw new Error('Invalid fixture hostname');
  const origins = Object.create(null);
  const endpoints = Object.create(null);

  const send = (response, status, body, extra = {}) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close', ...extra });
    response.end(JSON.stringify(body));
  };
  function handler(listener) {
    return async (request, response) => {
      const redirect = listener === 'same' && probePath.exec(request.url);
      const sink = sinkPath.exec(request.url);
      const direct = listener === 'same' && request.url === '/probe/direct';
      if (!redirect && !direct && (!sink || sink[1] !== listener)) {
        send(response, 404, {});
        return;
      }
      let bytes = 0;
      const parts = [];
      try {
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 1024) { request.destroy(); return; }
          parts.push(chunk);
        }
      } catch { response.destroy(); return; }

      if (redirect) {
        const [, target, code] = redirect;
        send(response, Number(code), {}, { Location: `${origins[target]}/sink/${target}-${code}` });
        return;
      }
      let body;
      try { body = JSON.parse(Buffer.concat(parts)); } catch { /* A redirect might arrive as a GET. */ }
      const result = {
        authorization: request.headers.authorization === fixtureBearer,
        plexHeader: request.headers['x-plex-token'] === fixtureHeader,
        plexBody: body?.accountToken === fixtureProof,
      };
      onObservation({ probe: direct ? 'direct' : `${sink[1]}-${sink[2]}`, method: request.method === 'POST' ? 'POST' : 'other', ...result });
      send(response, 200, result);
    };
  }

  async function close() {
    await Promise.all(Object.values(endpoints).map(server => new Promise(resolve => server.close(resolve))));
  }
  try {
    const limits = { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 };
    for (const type of ['same', 'cross', 'down']) {
      const tls = type !== 'down';
      const server = tls ? createHttpsServer({ ...limits, key, cert }, handler(type)) : createHttpServer(limits, handler(type));
      server.maxConnections = 16;
      endpoints[type] = server;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, address, () => { server.off('error', reject); resolve(); });
      });
      origins[type] = (tls ? 'https://' : 'http://') + (type === 'cross' ? alternateHost : host) + ':' + server.address().port;
    }
    return { origins, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , host, address, certFile, keyFile, alternateHost = host] = process.argv;
  if (!host || !address || !certFile || !keyFile) {
    console.error('Usage: node sync-transfer-fixture.mjs <TLS hostname> <bind IP> <cert PEM> <key PEM> [alternate TLS hostname]');
    process.exitCode = 2;
  } else {
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    const fixture = await openTransferFixture({ key, cert, host, alternateHost, address,
      onObservation: result => console.log(JSON.stringify(result)) });
    console.log('Roku probe origin:', fixture.origins.same);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fixture.close(); });
  }
}
