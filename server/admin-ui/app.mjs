// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Root input, CSRF and setup metadata are memory-only. Session cookie is HttpOnly.
const $ = (id) => document.getElementById(id);
const state = { csrf: null, blocked: false, busy: true, epoch: 0, requestId: null, phase: 'idle', connections: [],
  connection: null, libraries: [], selected: new Set(), status: null, retryAt: 0, expiresAt: 0, canSetup: true };
let pollTimer, statusTimer, retryTimer;
const returnedFromPlex = location.hash === '#plex-return';
if (returnedFromPlex) history.replaceState(null, '', location.pathname);
const messages = {
  too_many_attempts: 'Too many requests. Wait a minute, then try again.', slow_down: 'Plex is not ready for another check yet.',
  signin_rate_limited: 'Too many sign-in attempts. Wait a minute before starting again.',
  indexer_setup_in_progress: 'Another setup is pending. Cancel it in the original session or wait for it to expire.',
  provider_access_denied: 'Plex access changed. Start setup again and review the available libraries.',
  provider_auth_failed: 'Plex could not verify this sign-in. Start setup again.',
  invalid_provider_selection: 'That selection is no longer available. Choose a connection and load its libraries again.',
  lan_http_confirmation_required: 'Acknowledge private HTTP access before loading this connection.',
  provider_retry_later: 'The connection check is waiting before retrying. Check status for the remaining time.',
  provider_verifying: 'A connection check is already running.', provider_not_configured: 'No Plex access has been saved yet.',
  provider_authorization_changed: 'Access changed while saving. Check the saved connection before trying again.',
  provider_setup_unavailable: 'Setup could not finish. Check the connection status before trying to save again.',
  provider_unavailable: 'The media service could not be reached. Try again when it is available.',
  provider_dns_unavailable: 'The server could not resolve this Plex hostname. Check DNS on the Docker host. For a plex.direct address, check whether your DNS resolver allows it to return a private IP.',
  provider_tls_hostname_mismatch: 'The Plex certificate does not match this address. Choose a registered HTTPS hostname, or explicitly allow a listed private HTTP connection.',
  server_unavailable: 'The server is unavailable. Reload when it is running again.',
};
function say(text, error = false) { $('message').textContent = text; $('message').dataset.error = String(error); }
function stopTimers() { clearTimeout(pollTimer); clearTimeout(statusTimer); clearTimeout(retryTimer); }
function resetSetup() {
  state.epoch++; stopTimers(); state.requestId = null; state.phase = 'idle'; state.connection = null;
  state.connections = []; state.libraries = []; state.selected.clear(); state.busy = false;
  $('connections').replaceChildren(); $('libraries').replaceChildren(); $('review-libraries').replaceChildren();
  $('confirm').checked = false; $('media-http-ack').checked = false;
}
function forgetSession() {
  resetSetup(); state.csrf = null; state.status = null; state.retryAt = 0;
  $('admin-secret').value = ''; $('http-ack').checked = false; render();
}
async function api(path, { body, auth = true, method = 'POST', keepalive = false } = {}) {
  if (auth && !state.csrf) throw Object.assign(new Error(), { status: 401 });
  const response = await fetch('/api/v1/admin/' + path, { method, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
    // Firefox suppresses Origin under the document's no-referrer policy.
    // Override only API requests; same-origin mode still prevents other targets.
    referrerPolicy: 'same-origin', redirect: 'error', keepalive, signal: keepalive ? undefined : AbortSignal.timeout(40000),
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { 'X-Nostalgex-CSRF': state.csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  let data; try { data = await response.json(); } catch { /* Proxy errors may not be JSON. */ }
  if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: data?.error?.code });
  if (!data || typeof data !== 'object') throw new Error('Invalid server response');
  return data;
}
function failure(error) {
  if (error.status === 401) { forgetSession(); say('Your administrator session ended. Sign in again.', true); }
  else if (error.code === 'origin_denied' || error.code === 'host_denied' || error.code === 'transport_denied') {
    forgetSession(); state.blocked = true; say('Open the configured server address to sign in.', true);
  } else if (error.code === 'csrf_required') {
    forgetSession(); say('Your browser session changed. Reload this page to recover it.', true);
  } else if (['signin_invalidated', 'indexer_setup_invalidated', 'provider_proof_required'].includes(error.code) || error.status === 410) {
    resetSetup(); say('This Plex setup expired or was cancelled. Start a new sign-in.', true);
  } else say(messages[error.code] || 'The request could not finish. Check status before retrying a save.', true);
}
async function run(task) {
  const epoch = state.epoch; state.busy = true; render();
  try { await task(epoch); } catch (error) { if (epoch === state.epoch) failure(error); }
  finally { if (epoch === state.epoch) state.busy = false; render(); }
}
function updateRetry() {
  const seconds = Math.max(0, Math.ceil((state.retryAt - performance.now()) / 1000));
  $('revalidate').textContent = seconds ? `Retry in ${seconds}s` : 'Verify access again';
  $('revalidate').disabled = state.busy || Boolean(state.requestId) || seconds > 0;
  clearTimeout(retryTimer);
  if (seconds && state.csrf) retryTimer = setTimeout(updateRetry, 1000);
}
function render() {
  const signedIn = Boolean(state.csrf), active = Boolean(state.requestId);
  $('login-panel').hidden = signedIn || state.blocked;
  $('workspace').hidden = !signedIn; $('logout').hidden = !signedIn;
  $('login').disabled = state.busy || (location.protocol === 'http:' && !$('http-ack').checked);
  $('admin-secret').disabled = state.busy;
  $('status-refresh').disabled = state.busy;
  $('begin').disabled = state.busy || active || !state.canSetup;
  $('begin').textContent = state.status?.state === 'verified' ? 'Change Plex connection' : 'Sign in to Plex';
  $('cancel').hidden = !active; $('cancel').disabled = state.phase === 'saving';
  $('signin-panel').hidden = state.phase !== 'signin';
  $('connections-panel').hidden = !active || !state.connections.length;
  $('media-http').hidden = !state.connection?.requiresLanHttp;
  $('libraries-load').disabled = state.busy || !state.connection || (state.connection.requiresLanHttp && !$('media-http-ack').checked);
  $('libraries-panel').hidden = !state.libraries.length;
  $('save').disabled = state.busy || !state.selected.size || !$('confirm').checked;
  $('confirm').disabled = state.busy; $('media-http-ack').disabled = state.busy;
  for (const input of [...$('connections').querySelectorAll('input'), ...$('libraries').querySelectorAll('input')]) input.disabled = state.busy;
  $('review-empty').hidden = state.selected.size > 0;
  $('review-server').textContent = state.connection ? `${state.connection.name} · ${state.connection.origin}` : '';
  $('review-libraries').replaceChildren(...state.libraries.filter((l) => state.selected.has(l.id)).map((l) => { const item = document.createElement('li'); item.textContent = l.name; return item; }));
  $('workspace').setAttribute('aria-busy', String(state.busy)); updateRetry();
}
const statusText = {
  not_configured: ['No saved connection', 'Sign in to Plex to choose a server and video libraries.'],
  verified: ['Plex access verified', 'Saved access was verified at the last check.'],
  verification_required: ['Access needs verification', 'Check saved access before using this connection.'],
  verifying: ['Checking Plex access', 'The server is checking its saved connection.'],
  provider_unavailable: ['Plex is unavailable', 'Saved access is not currently verified. Retry when the service is reachable.'],
  authorization_required: ['Plex authorization needed', 'Sign in to Plex again, or retry after restoring access.'],
  storage_unavailable: ['Access storage needs recovery', 'Keep the existing data and private key. Ask your server administrator to check them.'],
  clock_unavailable: ['Server clock needs attention', 'Connection checks have stopped. Check the server clock before restarting.'],
  stopped: ['Connection checks stopped', 'Reload after the server has restarted.'],
};
async function loadStatus(epoch = state.epoch) {
  clearTimeout(statusTimer);
  let status;
  try { status = await api('provider/status'); }
  catch (error) {
    if (epoch !== state.epoch) return;
    if (error.status !== 404) throw error;
    state.canSetup = false; $('status-title').textContent = 'Provider setup is disabled';
    $('status-detail').textContent = 'Provider setup has not been enabled on this server.'; return;
  }
  if (epoch !== state.epoch) return;
  state.status = status; state.canSetup = true;
  const text = statusText[status.state] || ['Status unavailable', 'Check this server before continuing.'];
  $('status-title').textContent = text[0]; $('status-detail').textContent = text[1];
  state.retryAt = performance.now() + (Number.isFinite(status.retryIn) ? Math.max(0, Math.min(300, status.retryIn)) * 1000 : 0);
  $('revalidate').hidden = !['provider_unavailable', 'authorization_required', 'verification_required'].includes(status.state);
  if (status.state === 'verifying' && !state.requestId) statusTimer = setTimeout(() => { void run(loadStatus); }, 5000);
  render();
}
function activate(view) {
  if (view.role !== 'admin' || !/^nx_csrf_[A-Za-z0-9_-]{43}$/.test(view.csrfToken || '')) throw new Error('Invalid session');
  state.csrf = view.csrfToken; state.blocked = false; $('admin-secret').value = ''; say('Signed in. Review your provider connection below.'); render();
}
function choices(rows) {
  if (!Array.isArray(rows) || rows.length > 256 || rows.some((c) => !c || typeof c.id !== 'string' || typeof c.name !== 'string'
      || typeof c.origin !== 'string' || typeof c.requiresLanHttp !== 'boolean')) throw new Error('Invalid choices');
  state.connections = rows; state.connection = null; state.libraries = []; state.selected.clear();
  $('libraries').replaceChildren(); $('confirm').checked = false;
  $('connections').replaceChildren(...rows.map((choice) => {
    const label = document.createElement('label'); label.className = 'choice';
    const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'connection'; radio.value = choice.id;
    const text = document.createElement('span'), name = document.createElement('strong'), address = document.createElement('small');
    name.textContent = choice.name; address.textContent = choice.origin; text.append(name, address); label.append(radio, text);
    radio.addEventListener('change', () => { state.connection = choice; state.libraries = []; state.selected.clear(); $('libraries').replaceChildren(); $('confirm').checked = false; $('media-http-ack').checked = false; render(); });
    return label;
  }));
}
async function poll(epoch) {
  if (epoch !== state.epoch || !state.requestId) return;
  if (performance.now() >= state.expiresAt) { resetSetup(); say('This Plex setup expired. Start a new sign-in.', true); render(); return; }
  await run(async () => {
    let result;
    try { result = await api('provider/setup/poll', { body: { requestId: state.requestId } }); }
    catch (error) {
      if (epoch !== state.epoch) return;
      if (!['slow_down', 'too_many_attempts', 'provider_unavailable'].includes(error.code)) throw error;
      say('Waiting before checking Plex again. You can cancel this setup.');
      pollTimer = setTimeout(() => { void poll(epoch); }, error.code === 'too_many_attempts' ? 60000 : 10000); return;
    }
    if (epoch !== state.epoch) return;
    if (result.state === 'proof_ready') {
      const result = await api('provider/setup/resources', { body: { requestId: state.requestId } });
      if (epoch !== state.epoch) return;
      state.phase = 'choices'; choices(result.connections);
      say(result.connections.length ? 'Plex sign-in succeeded. Choose a registered connection, then load its libraries.' : 'No compatible Plex connections were found. Cancel setup and check your Plex server.');
    } else pollTimer = setTimeout(() => { void poll(epoch); }, Math.max(5, Math.min(30, result.interval || 5)) * 1000);
  });
}
$('login-form').addEventListener('submit', (event) => {
  event.preventDefault(); if ($('login').disabled) return;
  const body = { administratorSecret: $('admin-secret').value }; $('admin-secret').value = '';
  void run(async (epoch) => { let view; try { view = await api('session', { auth: false, body }); } finally { delete body.administratorSecret; }
    if (epoch === state.epoch) { activate(view); await loadStatus(epoch); } });
});
$('http-ack').addEventListener('change', render); $('media-http-ack').addEventListener('change', render); $('confirm').addEventListener('change', render);
$('status-refresh').addEventListener('click', () => { void run(loadStatus); });
$('revalidate').addEventListener('click', () => { void run(async (epoch) => { await api('provider/revalidate'); await loadStatus(epoch); }); });
$('begin').addEventListener('click', () => {
  if ($('begin').disabled) return;
  resetSetup(); state.phase = 'signin';
  say('Preparing Plex sign-in…');
  void run(async (epoch) => {
    const result = await api('provider/setup/start'); if (epoch !== state.epoch) return;
    state.requestId = result.requestId;
    const url = new URL(result.authorizationUrl);
    if (url.origin !== 'https://app.plex.tv' || url.pathname !== '/auth' || url.username || url.password || url.search || !url.hash.startsWith('#?')) throw new Error('Invalid authorization URL');
    // The callback is a fixed page on the already-validated current origin.
    // No caller redirect target, credentials or request ID in the callback URL.
    const callback = new URL('/admin/', location.origin); callback.hash = 'plex-return';
    const parameters = new URLSearchParams(url.hash.slice(2)); parameters.set('forwardUrl', callback.href);
    url.hash = '?' + parameters.toString();
    state.phase = 'redirecting';
    location.assign(url.href);
  });
});
$('libraries-load').addEventListener('click', () => { void run(async (epoch) => {
  state.libraries = []; state.selected.clear(); $('libraries').replaceChildren(); $('confirm').checked = false; render();
  const result = await api('provider/setup/libraries', { body: { requestId: state.requestId, connectionId: state.connection.id, allowLanHttp: $('media-http-ack').checked } });
  if (epoch !== state.epoch) return;
  if (!Array.isArray(result.libraries) || result.libraries.length > 128 || result.libraries.some((l) => !l || typeof l.id !== 'string' || typeof l.name !== 'string')) throw new Error('Invalid libraries');
  state.libraries = result.libraries; state.selected.clear(); $('confirm').checked = false;
  $('libraries').replaceChildren(...result.libraries.map((library) => {
    const label = document.createElement('label'); label.className = 'choice'; const check = document.createElement('input'); check.type = 'checkbox';
    const text = document.createElement('span'); text.textContent = library.name; label.append(check, text);
    check.addEventListener('change', () => { if (check.checked) state.selected.add(library.id); else state.selected.delete(library.id); $('confirm').checked = false; render(); }); return label;
  })); say(result.libraries.length ? 'Select libraries and review them before saving.' : 'This connection has no movie or show libraries. Choose another connection.');
}); });
$('save').addEventListener('click', () => { if ($('save').disabled) return; state.phase = 'saving';
  say('Saving access. Wait for confirmation before leaving this page.');
  void run(async (epoch) => {
    await api('provider/setup/complete', { body: { requestId: state.requestId, libraryIds: [...state.selected], confirm: true } });
    if (epoch !== state.epoch) return;
    resetSetup(); say('Plex access is saved. Indexing, device pairing and shared guides are not available yet.'); await loadStatus(state.epoch);
  });
});
$('cancel').addEventListener('click', () => { const requestId = state.requestId; resetSetup();
  void run(async (epoch) => { if (requestId) await api('provider/setup/cancel', { body: { requestId } });
    if (epoch === state.epoch) { say('Pending setup cancelled. Previously saved access is unchanged.'); await loadStatus(epoch); } });
});
$('logout').addEventListener('click', () => {
  const signingOut = api('session', { method: 'DELETE' }); forgetSession(); state.busy = true; render();
  void signingOut.then(() => say('Signed out.'), () => say('Could not confirm sign-out. Reload to check the session.', true)).finally(() => { state.busy = false; render(); });
});
async function resumeSetup(epoch) {
  if (!state.canSetup) return;
  const pending = await api('provider/setup/resume');
  if (epoch !== state.epoch) return;
  if (pending.state !== 'pending') {
    if (returnedFromPlex) say('This Plex setup expired, was cancelled or the server restarted. Start a new sign-in.', true);
    return;
  }
  state.requestId = pending.requestId; state.phase = 'signin';
  state.expiresAt = performance.now() + Math.max(1, Math.min(300, pending.expiresIn || 1)) * 1000;
  say('Checking Plex sign-in. If you cancelled at Plex, cancel this setup and try again.');
  pollTimer = setTimeout(() => { void poll(epoch); }, Math.max(5, Math.min(30, pending.interval || 5)) * 1000);
}
async function restore() {
  await run(async (epoch) => {
    try {
      const view = await api('session/restore', { auth: false });
      if (epoch === state.epoch) { activate(view); await loadStatus(epoch); await resumeSetup(epoch); }
    } catch (error) {
      if (error.status === 401) say(returnedFromPlex ? 'Your administrator session ended. Sign in again and restart Plex setup.' : 'Sign in to manage this server.');
      else if (!state.csrf) { state.blocked = true; throw error; }
      else throw error;
    }
  });
}
window.addEventListener('pagehide', () => {
  if (state.requestId && state.csrf && state.phase !== 'saving' && state.phase !== 'redirecting') void api('provider/setup/cancel', { body: { requestId: state.requestId }, keepalive: true }).catch(() => {});
  forgetSession();
});
window.addEventListener('pageshow', (event) => { if (event.persisted) void restore(); });
$('http-login').hidden = location.protocol !== 'http:';
$('transport').textContent = location.protocol === 'http:' ? 'LAN HTTP · unencrypted transport' : 'HTTPS transport';
void restore();
