// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Server-owned proof acquisition. Internal methods, never HTTP route handlers.
import { PlexAccessError, createPlexJsonClient } from './plex-client.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';

const fail = (code) => { throw new PlexAccessError(code); };
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const token = (v) => typeof v === 'string' && v.length > 0 && v.length <= 8192 && !/[\x00-\x20\x7f]/.test(v);
const pinValid = (p) => Number.isSafeInteger(p?.id) && p.id > 0 && typeof p.code === 'string' && /^[A-Za-z0-9_-]{4,256}$/.test(p.code);

export function createPlexSignIn({ credentials, requestContext, clientId, administratorAuthorization = createAdministratorAuthorizer({ credentials }), fetch: fetcher = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  if (!validId(clientId) || typeof requestContext !== 'function' || typeof fetcher !== 'function') fail('invalid_provider_configuration');
  const json = createPlexJsonClient({ clientId, fetch: fetcher }), records = new Map(), operations = new Set();
  let closed = false, starts = [];
  function admin(secret) {
    if (closed || !credentials.isAvailable()) fail('signin_unavailable');
    const actor = administratorAuthorization.authenticate(secret);
    if (actor?.role !== 'admin') fail('admin_required');
    return actor;
  }
  function context(requestId) {
    if (!validId(requestId)) return null;
    try {
      const c = requestContext(requestId);
      return c && c.requestId === requestId && ['pending', 'approving'].includes(c.state)
        && Number.isSafeInteger(c.expiresAt) && Number.isFinite(c.expiresMono)
        && c.expiresAt > now() && c.expiresAt <= now() + 300 && c.expiresMono > monotonicNow() ? c : null;
    } catch { return null; }
  }
  function invalidate(row) { row.invalid = true; row.accountToken = undefined; }
  function live(row) {
    const c = context(row.requestId);
    const ok = !closed && !row.invalid && records.get(row.requestId) === row && credentials.isAdministratorId(row.administratorId)
      && row.authorization.isCurrent()
      && c && c.expiresAt === row.requestExpiresAt && c.expiresMono === row.requestExpiresMono
      && row.expiresAt > now() && row.expiresMono > monotonicNow();
    if (!ok) invalidate(row);
    return !!ok;
  }
  function prune() {
    for (const row of records.values()) if (!live(row) && !row.busy) records.delete(row.requestId);
  }
  function remaining(row) { return Math.max(0, Math.floor(Math.min(row.expiresAt - now(), row.expiresMono - monotonicNow()))); }
  function ownedRecord(requestId, secret) {
    const actor = admin(secret); prune();
    const row = records.get(requestId);
    if (!row || row.administratorId !== actor.id || row.authorization.binding !== actor.binding || !live(row)) fail('signin_invalidated');
    return row;
  }
  function status(row) {
    return { state: row.accountToken ? 'proof_ready' : 'pending', expiresIn: remaining(row), interval: 5 };
  }
  function run(row, fn) {
    row.busy = true;
    const operation = (async () => {
      try { return await fn(); }
      finally { row.busy = false; if (!live(row)) records.delete(row.requestId); }
    })();
    operations.add(operation);
    operation.then(() => operations.delete(operation), () => operations.delete(operation));
    return operation;
  }
  return {
    async start(requestId, secret) {
      const actor = admin(secret); prune();
      const c = context(requestId);
      if (!c || c.state !== 'pending') fail('pairing_not_pending');
      if (records.has(requestId)) fail('signin_already_started');
      if (records.size >= 32) fail('signin_capacity');
      const tick = monotonicNow(); starts = starts.filter((t) => tick - t < 60);
      if (starts.length >= 32) fail('signin_rate_limited');
      starts.push(tick);
      const row = { requestId, administratorId: actor.id, authorization: actor, requestExpiresAt: c.expiresAt, requestExpiresMono: c.expiresMono,
        expiresAt: c.expiresAt, expiresMono: c.expiresMono, nextPoll: tick + 5 };
      records.set(requestId, row);
      return run(row, async () => {
        try {
          const pin = await json('https://plex.tv/api/v2/pins?strong=true', undefined, { method: 'POST' });
          if (!live(row)) fail('signin_invalidated');
          if (!pinValid(pin) || !Number.isSafeInteger(pin.expiresIn) || pin.expiresIn <= 0 || pin.expiresIn > 86400
              || (pin.authToken !== undefined && pin.authToken !== null && pin.authToken !== '')) fail('provider_unavailable');
          row.pinId = pin.id; row.code = pin.code;
          // Measure native lifetime from before the request, never from receipt.
          row.expiresAt = Math.min(row.expiresAt, now() + Math.floor(pin.expiresIn - (monotonicNow() - tick)));
          row.expiresMono = Math.min(row.expiresMono, tick + pin.expiresIn);
          if (!live(row)) fail('signin_invalidated');
          const query = new URLSearchParams({ clientID: clientId, code: pin.code, 'context[device][product]': 'Nostalgex Server' });
          return { requestId, authorizationUrl: 'https://app.plex.tv/auth#?' + query.toString(), expiresIn: remaining(row), interval: 5 };
        } catch (error) { invalidate(row); throw error; }
      });
    },
    status(requestId, secret) { return status(ownedRecord(requestId, secret)); },
    async poll(requestId, secret) {
      const row = ownedRecord(requestId, secret);
      if (row.busy) fail('signin_in_progress');
      if (row.accountToken) return status(row);
      if (row.nextPoll > monotonicNow()) fail('slow_down');
      row.nextPoll = monotonicNow() + 5;
      return run(row, async () => {
        const pin = await json('https://plex.tv/api/v2/pins/' + row.pinId);
        if (!live(row)) fail('signin_invalidated');
        if (!pinValid(pin) || pin.id !== row.pinId || pin.code !== row.code
            || (pin.authToken !== undefined && pin.authToken !== null && pin.authToken !== '' && !token(pin.authToken))) {
          invalidate(row); fail('provider_unavailable');
        }
        if (token(pin.authToken)) row.accountToken = pin.authToken;
        return status(row);
      });
    },
    cancel(requestId, secret) {
      const actor = admin(secret); prune();
      const row = records.get(requestId);
      if (!row || row.administratorId !== actor.id || row.authorization.binding !== actor.binding) fail('signin_invalidated');
      invalidate(row); if (!row.busy) records.delete(requestId);
      return { state: 'cancelled' };
    },
    // Private resolver callback only. Never serialize this value to a client.
    getProof(requestId, binding) {
      prune(); const row = records.get(requestId);
      if (!row || !live(row) || !row.accountToken || (binding !== undefined && row.authorization.binding !== binding)) return null;
      return Object.freeze({ requestId, accountToken: row.accountToken,
        expiresAt: Math.min(row.expiresAt, now() + Math.floor(row.expiresMono - monotonicNow())) });
    },
    async close() {
      closed = true;
      for (const row of records.values()) invalidate(row);
      await Promise.allSettled([...operations]); records.clear(); starts = [];
    },
  };
}
