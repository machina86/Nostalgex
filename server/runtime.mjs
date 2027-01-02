// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Provider-independent runtime. Never bootstrap credentials from a network call.
import filter from '../scripts/nostalgex-channel-filter.cjs';
import { lstat, readFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { transportAllowed } from './access-policy.mjs';
import { createStatusServer } from './server.mjs';
import { createIngressPolicy, createLanHttpNetworks } from './ingress.mjs';
import { openCredentialStore } from './credentials.mjs';
import { createAdminSessions } from './admin-sessions.mjs';
import { createAdminSessionHandler } from './admin-session-http.mjs';
import { openProviderVault } from './provider-vault.mjs';
import { createPlexProfileRevalidator, createPlexCanonicalRevalidator } from './plex-profile.mjs';
import { createProviderMaintenance } from './provider-maintenance.mjs';
import { createProviderMaintenanceHandler } from './provider-http.mjs';
import { createPlexIndexerSetup } from './plex-indexer.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';
import { createProviderSetupHandler } from './provider-setup-http.mjs';
import { loadIdentity } from './identity.mjs';
import { createAdminUiHandler } from './admin-ui.mjs';
import { createLineupDraftValidator } from './lineup-draft.mjs';
import { createLineupDraftHandler } from './lineup-draft-http.mjs';
import { createLineupStaging } from './lineup-staging.mjs';
import { createPlexLineupConsent } from './plex-lineup-consent.mjs';
import { openCanonicalLineup } from './canonical-lineup.mjs';
import { openLibraryIndex } from './library-index.mjs';
import { createPlexLibraryScan, plexGuidePlaybackReference } from './plex-library-scan.mjs';
import { openChannelSchedule } from './channel-schedule.mjs';
import { createGuideReader } from './guide-reader.mjs';
import { createGuideHandler } from './guide-http.mjs';
import { createBrowserGuideSessions } from './browser-guide-sessions.mjs';
import { openRokuDiscovery } from './roku-discovery.mjs';
import { createRokuHttpHandler } from './roku-http-channel.mjs';
import { createPlexPairingAdapters } from './plex-pairing.mjs';
import { createDeviceRenewalHandler } from './device-renewal-http.mjs';
import { createPairingHandler } from './pairing-http.mjs';
import { createPlexFetch } from './plex-transport.mjs';
import { createPlexJsonClient, plexPrincipalId } from './plex-client.mjs';

// Provider selection is confined to composition; refresh policy is generic.
const providerFactories = Object.freeze({ plex: { revalidator: createPlexProfileRevalidator, setup: createPlexIndexerSetup,
  consent: createPlexLineupConsent, lineupRevalidator: createPlexCanonicalRevalidator, libraryScan: createPlexLibraryScan,
  guidePlaybackReference: plexGuidePlaybackReference, pairing: createPlexPairingAdapters } });

export class ProvisioningRequiredError extends Error {}

async function requireProvisionedFile(file, message) {
  const info = await lstat(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info?.isFile()) throw new ProvisioningRequiredError(message);
}

function flag(value = 'off') {
  if (!['on', 'off'].includes(value)) throw new Error('Invalid runtime flag');
  return value === 'on';
}
function list(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid ingress configuration');
  return JSON.parse(value);
}

// One long-lived budget per route class. Exact paths only, with the same
// header, socket, origin and transport checks for every class.
function pollingIngress(options, paths, regularName, pollingName) {
  const policy = name => createIngressPolicy({ ...options, guidePages: name === 'guide', onLimit: retryAfter =>
    console.warn(`Server Sync: too_many_attempts group=${name} retryAfterSec=${retryAfter}`) });
  const regular = policy(regularName);
  const polling = policy(pollingName);
  return Object.freeze({
    authorize(request, flags) {
      return (paths.includes(request.url) ? polling : regular).authorize(request, flags);
    },
  });
}

// Validate all enabled ingress settings before opening stores or creating state.
export function readRuntimeConfiguration(env = process.env) {
  if (env.NOSTALGEX_SERVER_MODE !== 'on') throw new Error('Server Mode is disabled');
  const dataDirectory = env.NOSTALGEX_SERVER_DATA_DIR || '/data';
  const name = env.NOSTALGEX_SERVER_NAME || 'Nostalgex Server';
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\x00-\x1f\x7f]/.test(name)
      || typeof dataDirectory !== 'string') throw new Error('Invalid runtime configuration');
  let ingress = null;
  let origins = [];
  let ingressOptions;
  let hasHttpsOrigin = false;
  const publicHttpsOrigin = env.NOSTALGEX_PUBLIC_HTTPS_ORIGIN || '';
  const tlsProxyIp = env.NOSTALGEX_TLS_PROXY_IP || '';
  const allowHttpAdmin = flag(env.NOSTALGEX_ALLOW_HTTP_ADMIN);
  const rokuHttpOrigin = env.NOSTALGEX_ROKU_HTTP_ORIGIN || '';
  const allowHttpPlex = env.NOSTALGEX_ALLOW_HTTP_PLEX === undefined ? undefined : flag(env.NOSTALGEX_ALLOW_HTTP_PLEX);
  const browserLocalOrigin = env.NOSTALGEX_BROWSER_LOOPBACK_ORIGIN || undefined;
  const plexOwner = flag(env.NOSTALGEX_PLEX_OWNER);
  const trustedProxySocket = flag(env.NOSTALGEX_PROXY_SOCKET);
  if (flag(env.NOSTALGEX_ADMIN_MODE)) {
    origins = list(env.NOSTALGEX_SERVER_ORIGINS);
    if (publicHttpsOrigin || tlsProxyIp) {
      const target = new URL(publicHttpsOrigin);
      if (target.protocol !== 'https:' || target.origin !== publicHttpsOrigin || isIP(tlsProxyIp) !== 4) {
        throw new Error('A public HTTPS origin and exact TLS proxy IPv4 address are required');
      }
      if (Array.isArray(origins) && !origins.includes(publicHttpsOrigin)) origins.push(publicHttpsOrigin);
    }
    const trustedProxyAddresses = list(env.NOSTALGEX_TRUSTED_PROXY_ADDRESSES || '[]');
    const allowLanHttp = flag(env.NOSTALGEX_ALLOW_LAN_HTTP);
    const lanSetting = env.NOSTALGEX_LAN_HTTP_SUBNETS;
    const lanHttpNetworks = lanSetting === undefined ? undefined :
      createLanHttpNetworks(lanSetting, rokuHttpOrigin ? new URL(rokuHttpOrigin).hostname : '');
    if (browserLocalOrigin && (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(browserLocalOrigin) ||
        !origins.includes(browserLocalOrigin))) throw new Error('Browser guide loopback origin must match configured ingress');
    ingressOptions = { origins, trustedProxyAddresses, trustedProxySocket, allowLanHttp, browserLocalOrigin, lanHttpNetworks,
      allowHttpAdmin: lanHttpNetworks !== undefined || env.NOSTALGEX_ALLOW_HTTP_ADMIN === undefined || allowHttpAdmin };
    // A guide window can take several pages. Keep sign-in, viewer
    // session creation, edits and TV approvals on the original budget.
    ingress = pollingIngress(ingressOptions, ['/api/v1/guide', '/api/v1/admin/guide', '/api/v1/browser/guide'], 'control', 'guide');
    hasHttpsOrigin = origins.some((value) => value.toLowerCase().startsWith('https:'));
    // This process serves HTTP only. HTTPS must be attested by an explicitly
    // trusted TLS terminator, never an arbitrary forwarded header or downgrade.
    if (origins.some((value) => value.startsWith('http:')) && !allowLanHttp) throw new Error('LAN HTTP opt-in required');
    if (hasHttpsOrigin && !trustedProxySocket && !trustedProxyAddresses.length) throw new Error('TLS ingress required');
  }
  let provider = null;
  if (flag(env.NOSTALGEX_PROVIDER_MODE)) {
    const kind = env.NOSTALGEX_PROVIDER_KIND || 'plex', keyFile = env.NOSTALGEX_PROVIDER_KEY_FILE;
    if (!ingress || !Object.hasOwn(providerFactories, kind) || typeof keyFile !== 'string' || !isAbsolute(keyFile)
        || keyFile.length > 4096 || /[\x00-\x1f\x7f]/.test(keyFile)) throw new Error('Invalid provider runtime configuration');
    provider = { kind, keyFile };
  }
  const rokuPairingPreview = flag(env.NOSTALGEX_ROKU_PAIRING_PREVIEW);
  const rokuPairing = flag(env.NOSTALGEX_ROKU_PAIRING) || Boolean(publicHttpsOrigin);
  if ((rokuPairing || rokuPairingPreview) && (!provider || !hasHttpsOrigin)) throw new Error('Roku pairing requires Plex and HTTPS ingress');
  if (rokuHttpOrigin) {
    const target = new URL(rokuHttpOrigin);
    if (!provider || !origins.includes(rokuHttpOrigin) || target.origin !== rokuHttpOrigin || target.protocol !== 'http:' ||
        isIP(target.hostname) !== 4 || target.hostname.startsWith('127.') ||
        !transportAllowed({ remoteAddress: target.hostname, allowLanHttp: true })) {
      throw new Error('Protected Roku HTTP pairing requires a configured private IPv4 HTTP origin');
    }
  }
  let rokuDiscoveryOrigin = '';
  if (flag(env.NOSTALGEX_ROKU_DISCOVERY)) {
    const advertised = origins.filter(origin => origin === rokuHttpOrigin || (rokuPairing &&
      /^https:\/\/[a-z0-9.-]{1,253}(?::[1-9][0-9]{0,4})?$/.test(origin)));
    rokuDiscoveryOrigin = env.NOSTALGEX_ROKU_DISCOVERY_ORIGIN || (advertised.length === 1 ? advertised[0] : '');
    if (!advertised.includes(rokuDiscoveryOrigin)) {
      throw new Error('Roku discovery requires a configured Roku pairing origin');
    }
  }
  // Device polling and browser approval have independent limits even when
  // both arrive at the backend through the same nginx socket peer.
  // A challenge and the exchange it enables are separate operations.
  const rokuHttpIngress = rokuHttpOrigin ? pollingIngress(ingressOptions, ['/api/v1/roku/http-challenge'], 'roku_exchange', 'roku_challenge') : null;
  if (plexOwner && (!provider || env.NOSTALGEX_LAN_HTTP_SUBNETS === undefined)) throw new Error('Plex ownership requires the private browser ingress policy');
  return { dataDirectory, name, ingress, provider, plexOwner, trustedProxySocket, rokuPairing, rokuPairingPreview, browserLocalOrigin, rokuDiscoveryOrigin,
    rokuHttpOrigin, rokuHttpIngress, allowHttpAdmin, allowHttpPlex };
}

export async function createServerRuntime({ env = process.env, fetch = createPlexFetch() } = {}) {
  const config = readRuntimeConfiguration(env);
  let credentials, sessions, vault, maintenance, setup, staging, lineupConsent, canonical, lineupMaintenance, libraryIndex, channelSchedule;
  let devicePairing, discovery, server, closePromise, closing = false;
  const pending = new Set();
  async function closeStores() {
    const results = [];
    for (const close of [() => discovery?.close(), () => devicePairing?.close(), () => channelSchedule?.close(), () => libraryIndex?.close(), () => lineupMaintenance?.close(), () => canonical?.close(), () => lineupConsent?.close(),
      () => setup?.close(), () => maintenance?.close(), () => vault?.close(), () => credentials?.close()]) {
      try { await close(); } catch (error) { results.push(error); }
    }
    if (results.length) throw new Error('Provider storage cleanup required');
  }
  try {
    let handler, readGuide;
    if (config.ingress) {
      // Missing identity/credentials must not become fresh remote setup state.
      for (const file of ['identity.json', 'credentials.json']) {
        await requireProvisionedFile(join(config.dataDirectory, file),
          'Administrator files are missing or invalid. Check the Compose setup service and backend data volume. See docs/SERVER-MODE.md.');
      }
      credentials = await openCredentialStore({ dataDirectory: config.dataDirectory });
      sessions = createAdminSessions({ credentials });
      const serverId = config.provider ? await loadIdentity(config.dataDirectory) : undefined;
      let plexOwner;
      if (config.plexOwner) {
        const plex = createPlexJsonClient({ clientId: 'nostalgex-server-' + serverId, fetch });
        plexOwner = { credentials, verify: async token => plexPrincipalId(await plex('https://plex.tv/api/v2/user', token)) };
      }
      const sessionHandler = createAdminSessionHandler({ ingress: config.ingress, sessions, plexOwner });
      const uiHandler = await createAdminUiHandler({ ingress: config.ingress });
      let providerHandler, setupHandler, lineupHandler, guideHandler, renewalHandler, pairingHandler, rokuHttpHandler;
      if (config.provider) {
        const catalog = filter.withAddOns(JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8')), ['countries']);
        const validate = createLineupDraftValidator({ catalog, providerKind: config.provider.kind });
        const administratorAuthorization = createAdministratorAuthorizer({ credentials, sessions });
        await requireProvisionedFile(join(config.dataDirectory, 'provider-vault.json'),
          'Provider vault file is missing or invalid. Check the Compose setup service and backend data volume. See docs/SERVER-MODE.md.');
        await requireProvisionedFile(config.provider.keyFile,
          'Provider key file is missing or invalid. Check the configured key mount. For an existing deployment, restore the original key.');
        vault = await openProviderVault({ dataDirectory: config.dataDirectory, keyFile: config.provider.keyFile });
        canonical = await openCanonicalLineup({ storage: vault.openLineupStorage(), validate, catalog });
        staging = createLineupStaging({ administratorAuthorization, validate, readBase: canonical.base });
        const revalidator = providerFactories[config.provider.kind].revalidator({ credentials, vault, fetch });
        maintenance = createProviderMaintenance({ vault, revalidator });
        await maintenance.start(); // Failure withholds verification but leaves admin recovery available.
        providerHandler = createProviderMaintenanceHandler({ ingress: config.ingress, sessions, maintenance });
        const clientId = 'nostalgex-server-' + serverId;
        const provider = providerFactories[config.provider.kind];
        devicePairing = provider.pairing({ credentials, canonical, plex: { clientId }, fetch, administratorAuthorization });
        renewalHandler = createDeviceRenewalHandler({ ingress: config.ingress, credentials, renew: devicePairing.renew,
          enableAuthorizationRenewal: Boolean(config.rokuPairing || config.rokuPairingPreview || config.rokuHttpOrigin) });
        pairingHandler = createPairingHandler({ ingress: config.ingress, sessions, pairing: devicePairing.pairing, credentials,
          enableAuthorizationPairing: Boolean(config.rokuPairing || config.rokuPairingPreview || config.rokuHttpOrigin) });
        setup = provider.setup({ credentials, vault, fetch, clientId, administratorAuthorization });
        lineupConsent = provider.consent({ credentials, fetch, clientId, staging, administratorAuthorization });
        libraryIndex = await openLibraryIndex({ dataDirectory: config.dataDirectory, canonical, scan: provider.libraryScan({ clientId, fetch }),
          onAccessFailure: () => lineupMaintenance.configurationInvalidated(), onReady: () => { void channelSchedule.update(); } });
        channelSchedule = await openChannelSchedule({ dataDirectory: config.dataDirectory, canonical, libraryIndex });
        readGuide = createGuideReader({ canonical, credentials, channelSchedule, libraryIndex, playbackReference: provider.guidePlaybackReference });
        const browserSessions = createBrowserGuideSessions({ canonical, clientId, fetch, localOrigin: config.browserLocalOrigin });
        guideHandler = createGuideHandler({ ingress: config.ingress, credentials, readGuide, sessions, administratorAuthorization, browserSessions });
        if (config.rokuHttpOrigin) {
          rokuHttpHandler = createRokuHttpHandler({ ingress: config.ingress, deviceIngress: config.rokuHttpIngress, sessions, origin: config.rokuHttpOrigin,
            serverId, localOrigin: config.browserLocalOrigin, allowHttpAdmin: config.allowHttpAdmin,
            ticketKey: vault.rokuHttpTicketKey(), pairing: pairingHandler,
            approve: (code, authorization) => devicePairing.pairing.approve(code, authorization),
            renew: renewalHandler, guide: guideHandler, ready: () => channelSchedule.status().state === 'prepared' });
        }
        const lineupRevalidator = provider.lineupRevalidator({ credentials, canonical, clientId, fetch, onVerified: () => {
          void libraryIndex.update();
          void channelSchedule.update();
        } });
        lineupMaintenance = createProviderMaintenance({ vault: canonical.verificationStorage, revalidator: lineupRevalidator });
        void lineupMaintenance.start();
        lineupHandler = createLineupDraftHandler({ ingress: config.ingress, sessions, validate, staging, canonical, lineupConsent,
          maintenance: lineupMaintenance, libraryIndex, channelSchedule, browserSessions, rokuHttpOrigin: config.rokuHttpOrigin });
        setupHandler = createProviderSetupHandler({ ingress: config.ingress, sessions, setup, maintenance, lineupConsent,
          allowHttpPlex: config.allowHttpPlex });
      }
      handler = (request, response) => {
        if (closing) {
          response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
          response.end('{"error":{"code":"server_unavailable"}}\n');
          return true;
        }
        const operation = (async () => {
          if (uiHandler(request, response)) return true;
          if (rokuHttpHandler && await rokuHttpHandler(request, response)) return true;
          if (guideHandler && await guideHandler(request, response)) return true;
          if (renewalHandler && await renewalHandler(request, response)) return true;
          if (pairingHandler && await pairingHandler(request, response)) return true;
          if (lineupHandler && await lineupHandler(request, response)) return true;
          if (setupHandler && await setupHandler(request, response)) return true;
          if (providerHandler?.(request, response)) return true;
          return sessionHandler(request, response);
        })();
        pending.add(operation);
        operation.then(() => pending.delete(operation), () => pending.delete(operation));
        return operation;
      };
    }
    function rokuStatus(request) {
      // The bare Unix health probe checks liveness without using nginx's
      // shared request budget. Capability status needs its forwarding headers.
      if (config.trustedProxySocket && !request.headers['x-forwarded-for']) return;
      let context;
      try {
        context = config.ingress.authorize(request);
      } catch { return; }
      const capability = context.origin === config.rokuHttpOrigin ? 'roku_http_pairing' :
        context.encrypted && config.rokuPairing ? 'roku_pairing' : '';
      if (!capability) return;
      const ready = channelSchedule.status().state === 'prepared';
      return { ready, capability };
    }
    server = await createStatusServer({ dataDirectory: config.dataDirectory, name: config.name, handler,
      rokuStatus: config.rokuPairing || config.rokuHttpOrigin ? rokuStatus : undefined });
    if (config.rokuDiscoveryOrigin) {
      discovery = await openRokuDiscovery({
        origin: config.rokuDiscoveryOrigin, id: await loadIdentity(config.dataDirectory), name: config.name.trim(),
        ready: () => !closing && channelSchedule.status().state === 'prepared',
      });
    }
    return Object.freeze({
      server,
      trustedProxySocket: config.trustedProxySocket,
      readGuide,
      devicePairing,
      close() {
        if (!closePromise) {
          closing = true;
          sessions?.close(); // Invalidate before draining login bodies.
          staging?.close();
          channelSchedule?.close().catch(() => {});
          libraryIndex?.close().catch(() => {});
          lineupMaintenance?.close().catch(() => {});
          lineupConsent?.close().catch(() => {});
          // Stop timers/provider decisions before waiting for HTTP bodies.
          const providerStop = maintenance?.close();
          providerStop?.catch(() => {}); // Report below after all resources drain.
          setup?.close().catch(() => {});
          closePromise = (async () => {
            const timer = setTimeout(() => server.closeAllConnections(), 5000);
            timer.unref();
            try {
              await new Promise((resolve, reject) => server.close((error) => {
                if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve();
              }));
              await Promise.allSettled([...pending]);
            } finally { clearTimeout(timer); await closeStores(); }
          })();
        }
        return closePromise;
      },
    });
  } catch (error) {
    sessions?.close();
    staging?.close();
    await closeStores();
    throw error;
  }
}
