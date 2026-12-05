#!/usr/bin/env node
// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Serves only synthetic transfers. No real credential is expected or logged.
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createIngressPolicy } from '../../../server/ingress.mjs';
import { createDeviceRenewalHandler } from '../../../server/device-renewal-http.mjs';
import { createPairingHandler } from '../../../server/pairing-http.mjs';
import { createSyntheticPairing } from './sync-pairing-fixture.mjs';

const fixtureBearer = 'Bearer nx-transfer-fixture-bearer';
const fixtureHeader = 'nx-transfer-fixture-plex';
const fixtureProof = 'nx-transfer-fixture-proof';
const fixtureAuthorizationProof = 'nx-transfer-fixture-authorization-proof';
const fixtureDeviceCode = 'a'.repeat(43);
const fixtureProofHeader = `Bearer ${fixtureDeviceCode}.${fixtureAuthorizationProof}`;
const pairingPath = /^\/api\/v1\/pairing\/(requests|(?:proof|poll|token|cancel|recover)-authorization)$/;
const renewalPath = '/api/v1/device/renew-authorization';
const probePath = /^\/probe\/(same|cross|down)-(307|308)$/;
const sinkPath = /^\/sink\/(same|cross|down)-(307|308)$/;
const authorizationPath = /^\/auth\/(probe|hop|sink)\/((?:via-)?(same|cross|down|hostname))-(301|302|303|307|308)$/;
const allowedHost = /^[A-Za-z0-9.-]{1,253}$/;

export async function openTransferFixture({ key, cert, host = 'localhost', alternateHost = host, address = '127.0.0.1',
  basePort = 0, onObservation = () => {} }) {
  if (!allowedHost.test(host) || !allowedHost.test(alternateHost)) throw new Error('Invalid fixture hostname');
  const origins = Object.create(null);
  const endpoints = Object.create(null);
  let handlePairing, handleRenew, closePairing;

  const send = (response, status, body, extra = {}) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close', ...extra });
    response.end(JSON.stringify(body));
  };
  function handler(listener) {
    return async (request, response) => {
      const operation = pairingPath.exec(request.url?.split('?')[0]);
      if (operation && handlePairing && (listener === 'same' || listener === 'down')) {
        await handlePairing(request, response);
        onObservation({ probe: 'pairing-' + operation[1], status: response.statusCode, method: request.method === 'POST' ? 'POST' : 'other' });
        return;
      }
      if (request.url?.split('?')[0] === renewalPath && handleRenew && (listener === 'same' || listener === 'down')) {
        await handleRenew(request, response);
        onObservation({ probe: 'renewal-authorization', status: response.statusCode, method: request.method === 'POST' ? 'POST' : 'other' });
        return;
      }
      const redirect = listener === 'same' && probePath.exec(request.url);
      const sink = sinkPath.exec(request.url);
      const direct = listener === 'same' && request.url === '/probe/direct';
      const authorization = authorizationPath.exec(request.url);
      const authorizationDirect = listener === 'same' && request.url === '/auth/probe/direct';
      const [, stage, route, target, status] = authorization || [];
      const hostnameTarget = target === 'hostname';
      const sinkMatches = hostnameTarget ? listener === 'same' && request.headers.host === new URL(origins.hostname || origins.same).host : target === listener;
      const authorizationRoute = authorization && (!hostnameTarget || origins.hostname) &&
        (stage === 'sink' ? sinkMatches : listener === 'same' && (stage === 'probe' || route.startsWith('via-')));
      if (!redirect && !direct && (!sink || sink[1] !== listener) && !authorizationRoute && !authorizationDirect) {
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
      if (authorizationRoute || authorizationDirect) {
        const result = {
          authorization: request.headers.authorization === fixtureProofHeader,
          method: request.method === 'POST' || request.method === 'GET' ? request.method : 'other',
        };
        onObservation({ probe: authorizationDirect ? 'authorization-direct' : `authorization-${stage}-${route}-${status}`, ...result });
        if (stage === 'probe' || stage === 'hop') {
          const via = stage === 'probe' && route.startsWith('via-');
          send(response, Number(status), {}, {
            Location: `${via ? origins.same : origins[target]}/auth/${via ? 'hop' : 'sink'}/${route}-${status}`,
          });
          return;
        }
        send(response, 200, authorizationDirect ? { ...result, alternateHostname: Boolean(origins.hostname) } : result);
        return;
      }
      let body;
      try { body = JSON.parse(Buffer.concat(parts)); } catch { /* A redirect might arrive as a GET. */ }
      const result = {
        authorization: request.headers.authorization === fixtureBearer,
        plexHeader: request.headers['x-plex-token'] === fixtureHeader,
        plexBody: body?.accountToken === fixtureProof,
      };
      const observation = { probe: direct ? 'direct' : `${sink[1]}-${sink[2]}`, method: request.method === 'POST' ? 'POST' : 'other', ...result };
      if (direct && !result.plexBody) {
        if (!bytes) observation.bodyMarker = 'empty_body';
        else if (body?.accounttoken === fixtureProof) observation.bodyMarker = 'lowercase_key';
        else observation.bodyMarker = 'marker_not_found';
      }
      onObservation(observation);
      send(response, 200, result);
    };
  }

  async function close() {
    await Promise.all(Object.values(endpoints).map(server => new Promise(resolve => server.close(resolve))));
    await closePairing?.();
  }
  try {
    const limits = { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 };
    for (const [index, type] of ['same', 'cross', 'down'].entries()) {
      const tls = type !== 'down';
      const server = tls ? createHttpsServer({ ...limits, key, cert }, handler(type)) : createHttpServer(limits, handler(type));
      server.maxConnections = 16;
      endpoints[type] = server;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(basePort ? basePort + index : 0, address, () => { server.off('error', reject); resolve(); });
      });
      origins[type] = (tls ? 'https://' : 'http://') + (type === 'cross' ? alternateHost : host) + ':' + server.address().port;
    }
    if (alternateHost.toLowerCase() !== host.toLowerCase()) {
      origins.hostname = `https://${alternateHost}:${endpoints.same.address().port}`;
    }
    const { credentials, pairing, renew } = createSyntheticPairing({ fixtureDeviceCode, fixtureAuthorizationProof, onObservation });
    closePairing = pairing.close;
    const ingress = createIngressPolicy({ origins: [origins.same, origins.down], allowLanHttp: true });
    handlePairing = createPairingHandler({
      ingress,
      enableAuthorizationPairing: true, credentials, pairing,
    });
    handleRenew = createDeviceRenewalHandler({ ingress, credentials, renew, enableAuthorizationRenewal: true });
    return { origins, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , host, address, certFile, keyFile, alternateHost = host, port = '0'] = process.argv;
  if (!host || !address || !certFile || !keyFile || !/^\d{1,5}$/.test(port) || Number(port) > 65533) {
    console.error('Usage: node sync-transfer-fixture.mjs <TLS hostname> <bind IP> <cert PEM> <key PEM> [alternate TLS hostname] [base port]');
    process.exitCode = 2;
  } else {
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    const fixture = await openTransferFixture({ key, cert, host, alternateHost, address, basePort: Number(port),
      onObservation: result => console.log(JSON.stringify(result)) });
    console.log('Roku probe origin:', fixture.origins.same);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fixture.close(); });
  }
}
