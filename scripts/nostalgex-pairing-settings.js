// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  async function request(path, signal, body, csrf, { accountToken, method = 'POST' } = {}) {
    const response = await global.fetch('/api/v1/admin/' + path, { method, mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
      signal: AbortSignal.any([signal, AbortSignal.timeout(path === 'lineup/consent/verify' ? 35000 : 8000)]),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-Nostalgex-CSRF': csrf } : {}),
        ...(accountToken ? { Authorization: 'Bearer ' + accountToken } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let result;
    try { result = await response.json(); } catch { /* A proxy may return an error page. */ }
    if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: result?.error?.code,
      retryAfter: Number(response.headers.get('Retry-After')) });
    if (!result || typeof result !== 'object') throw new Error('Invalid pairing response');
    return result;
  }

  function authorizedGuide(csrf) {
    return (path, signal, body) => request(path, signal, body, csrf);
  }

  function normalizeApprovalCode(value) {
    const code = value.replace(/[\s-]/g, '').toUpperCase();
    if (/^[0-9A-F]{32}$/.test(code) || /^[2-9A-HJ-NP-Z]{8}$/.test(code)) return code;
    return '';
  }

  function viewerGuide(accountToken) {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(global.location.hostname);
    if (!accountToken || !['https:', 'http:'].includes(global.location.protocol) ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return null;
    const checkLan = global.location.protocol === 'http:' && !local;
    let session, expiresAt;
    async function viewerRequest(path, credential, body, signal) {
      const response = await global.fetch('/api/v1/browser/' + path, { method: 'POST', mode: 'same-origin', credentials: 'omit',
        cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(credential ? { Authorization: 'Bearer ' + credential } : {}) },
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: result?.error?.code,
        retryAfter: Number(response.headers.get('Retry-After')) });
      if (!result || typeof result !== 'object') throw new Error('Invalid guide response');
      return result;
    }
    return async function read(path, signal, body) {
      const editing = path === 'lineup/editor' || path === 'lineup/update';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!session || (!body?.cursor && performance.now() >= expiresAt)) {
          if (checkLan) {
            // The same endpoint checks ingress before it asks for Plex proof.
            try {
              await viewerRequest('guide-session', undefined, undefined, signal);
              throw new Error('Unexpected LAN HTTP guide probe response');
            } catch (error) {
              if (error.status !== 401 || error.code !== 'browser_plex_access_required') throw error;
            }
          }
          session = await viewerRequest('guide-session', accountToken, {}, signal);
          expiresAt = performance.now() + 240000;
          if (!session.view || (session.view.state === 'published' && !/^nx_viewer_[A-Za-z0-9_-]{43}$/.test(session.token))) {
            session = undefined;
            throw new Error('Invalid guide session');
          }
        }
        if (path === 'lineup/current') return { ...session.view };
        if (!session.token) throw Object.assign(new Error(), { view: session.view });
        const token = editing ? session.editorToken : session.token;
        if (editing && !/^nx_editor_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid lineup editor session');
        try {
          const result = await viewerRequest(editing ? path : 'guide', token, body, signal);
          session.view.configRevision = result.configRevision;
          return result;
        } catch (error) {
          if (error.code !== 'browser_guide_session_required' && error.code !== 'guide_access_required') throw error;
          session = undefined;
          if (attempt > 0) throw error;
        }
      }
    };
  }

  function mount(panel) {
    if (!panel || !['https:', 'http:'].includes(global.location.protocol) ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return null;

    const $ = name => panel.querySelector(`[data-pair-${name}]`);
    const login = $('login'), approval = $('approval'), message = $('message');
    const owner = $('owner'), ownerAction = $('owner-action'), ownerHint = $('owner-hint');
    const transportMessage = $('transport-message');
    const secret = login.querySelector('input'), code = approval.querySelector('input'), approve = approval.querySelector('button');
    const approvalStatus = $('approval-status'), approvalSpinner = $('approval-spinner'), approvalMessage = $('approval-message');
    const lineupPanel = $('lineup'), lineupState = $('lineup-state'), consentHint = $('consent-hint');
    const start = $('start'), retry = $('retry'), cancel = $('cancel'), disable = $('disable');
    const progress = $('progress'), progressText = $('progress-text'), spinner = $('spinner');
    let visit, available = false, transportBlocked = '', restoring = false, busy = false, csrf, lineup, pending, captureDraft, approvingDevice = false;
    let timer, httpOrigin, monitoring = false, paused = false, phase = '';
    let onLineup, ownerState, accountToken;

    const api = (path, signal, body) => request(path, signal, body, csrf);
    function notify(view, published = false) { onLineup?.(view, authorizedGuide(csrf), published); }

    function render() {
      panel.hidden = !visit || (!available && !transportBlocked);
      transportMessage.hidden = !transportBlocked;
      transportMessage.textContent = transportBlocked;
      login.hidden = !available || restoring || Boolean(csrf) || ownerState === 'claimable' || ownerState === 'linked';
      owner.hidden = !available || restoring || !ownerState || (csrf ? ownerState === 'linked' : ownerState === 'unlinked');
      ownerAction.hidden = ownerState === 'lan_required';
      ownerAction.textContent = ownerState === 'linked' ? 'SIGN IN WITH PLEX' : 'MAKE THIS PLEX ACCOUNT THE OWNER';
      ownerHint.textContent = ownerState === 'linked' ? 'Sign in with the Plex account that owns this server to manage Server Sync.' :
        ownerState === 'lan_required' ? 'Open Server Sync from your local network to choose the Plex owner.' :
        'Your signed-in Plex account will be able to manage Server Sync and approve TVs from any allowed browser.';
      approval.hidden = restoring || !csrf;
      const prefillApproval = !approval.hidden && lineup && scannedCode;
      if (prefillApproval) {
        code.value = scannedCode.match(/.{4}/g).join('-');
        scannedCode = '';
        approvalMessage.textContent = '';
      }
      approvalStatus.hidden = !approvalMessage.textContent;
      approvalSpinner.hidden = !approvingDevice;
      lineupPanel.hidden = restoring || !csrf || !lineup;
      const saved = lineup?.state === 'published';
      lineupState.textContent = pending ? 'Plex approval for the selected libraries' : saved ? 'Sync lineup saved' : 'Share this Plex lineup';
      start.textContent = saved ? 'UPDATE SYNC LINEUP' : 'ALLOW SYNC';
      start.hidden = Boolean(pending);
      consentHint.hidden = Boolean(pending);
      progress.hidden = !phase;
      if (progressText.textContent !== phase) progressText.textContent = phase;
      spinner.hidden = paused || (!pending && !monitoring);
      retry.hidden = !paused || (!pending && !monitoring);
      cancel.hidden = !pending;
      disable.hidden = !saved || Boolean(pending);
      for (const element of [secret, code, login.querySelector('button'), ownerAction, approve, start, retry, cancel, disable]) {
        element.disabled = busy;
      }
      if (prefillApproval) approval.scrollIntoView({ block: 'nearest' });
    }

    function session(view) {
      if (view.role !== 'admin' || typeof view.csrfToken !== 'string' || !/^nx_csrf_[A-Za-z0-9_-]{43}$/.test(view.csrfToken)) {
        throw new Error('Invalid administrator session');
      }
      csrf = view.csrfToken;
    }

    async function loadLineup(signal) {
      const view = await api('lineup/current', signal);
      if (signal.aborted) return;
      lineup = view;
      httpOrigin = view.rokuHttpOrigin;
      notify(view);
      const consent = await api('lineup/consent/resume', signal);
      if (!signal.aborted) {
        pending = consent.state === 'idle' ? undefined : consent;
        monitoring = view.state === 'published' && !pending;
        phase = pending ? 'Waiting for Plex approval…' : monitoring ? 'Checking shared guide status…' : '';
      }
    }

    async function run(task, moveFocus = true, feedback = message) {
      if (busy || !visit || !available) return false;
      const current = visit;
      busy = true;
      if (moveFocus) feedback.textContent = '';
      render();
      let focus;
      try {
        focus = await task(current.signal);
        return current === visit;
      }
      catch (error) {
        if (current !== visit) return false;
        if (error.status === 401 || error.code === 'csrf_required') {
          csrf = lineup = pending = undefined;
          monitoring = false;
          approvalMessage.textContent = '';
          message.textContent = ownerState === 'linked' ? 'Sign in again with the Plex owner account.' : 'Sign in with the server administrator key.';
          focus = ownerState === 'linked' ? ownerAction : secret;
        } else if (error.code === 'plex_owner_required') {
          feedback.textContent = 'This Plex sign-in could not be verified as the server owner.';
          focus = ownerAction;
        } else if (error.code === 'plex_owner_unavailable') {
          feedback.textContent = 'Could not verify your account with Plex. Try again.';
          focus = ownerAction;
        } else if (error.code === 'plex_owner_state_changed') {
          await loadOwnerState(current.signal);
          if (current !== visit) return false;
          feedback.textContent = 'Server ownership changed. Sign in again to continue.';
          focus = ownerAction;
        } else if (error.code === 'provider_access_unverified' || error.code === 'approval_in_progress') {
          feedback.textContent = 'Finish connecting the TV, then try approval again.';
          focus = code;
        } else if (error.code === 'already_decided' && feedback === approvalMessage) {
          feedback.textContent = 'A decision was already recorded for this code. Check the TV.';
          focus = code;
        } else if (error.code === 'invalid_user_code' || error.code === 'authorization_changed') {
          feedback.textContent = 'This pairing request is no longer available. Start pairing again on the TV for a new code.';
          focus = code;
        } else if (error.status === 429 && feedback === approvalMessage) {
          feedback.textContent = 'The server is busy. Wait a moment, then try Approve again.';
          focus = code;
        } else if (feedback === approvalMessage) {
          feedback.textContent = 'Could not approve this TV. Try again.';
          focus = code;
        } else if (error.code === 'slow_down') {
          message.textContent = 'Wait a few seconds before checking Plex approval again.';
        } else if (error.status === 429) {
          feedback.textContent = 'Server Sync is busy. Wait a minute, then try again.';
        } else if (error.status === 410) {
          pending = undefined;
          phase = '';
          message.textContent = 'The Plex approval expired. Start again from Settings.';
        } else if (error.code === 'lan_http_confirmation_required') {
          message.textContent = 'This Plex source requires LAN HTTP. Use a Plex HTTPS connection or enable NOSTALGEX_ALLOW_HTTP_PLEX on the server.';
        } else if (error.code === 'provider_dns_unavailable') {
          message.textContent = 'The Nostalgex server could not resolve any address Plex provided. Retry to check again.';
        } else if (error.code === 'provider_tls_hostname_mismatch') {
          message.textContent = 'The Plex certificate did not match the server hostname. Check the Plex HTTPS address, then retry.';
        } else if (error.code === 'provider_access_denied') {
          message.textContent = 'The server could not verify access to every selected Plex library. Check the Plex account and library permissions, then retry.';
        } else if (error.code === 'provider_unavailable') {
          message.textContent = 'The server could not reach Plex to verify your libraries. Check that Plex is running and reachable from Docker, then retry.';
        } else if (error.message === 'guide_preparation_failed') {
          message.textContent = 'The server could not prepare the shared guide. Check Plex access and server status, then retry.';
        } else if (error.message?.startsWith('plex_') || error.message === 'lineup_selection_changed') {
          message.textContent = 'Check your Plex connection and selected libraries, then try again.';
        } else feedback.textContent = 'Could not complete this server sync request. Try again.';
        return false;
      } finally {
        if (current === visit) {
          busy = approvingDevice = false;
          render();
          if (moveFocus) focus?.focus();
        }
      }
    }

    function schedule(delay = 0) {
      clearTimeout(timer);
      if (!visit || paused || (!pending && !monitoring)) return;
      timer = setTimeout(async () => {
        if (busy) { schedule(1000); return; }
        const current = visit;
        const approving = Boolean(pending);
        const ok = await run(async signal => {
          if (!pending) {
            const [index, guide] = await Promise.all([
              api('lineup/index-status', signal), api('lineup/schedule-status', signal),
            ]);
            if (signal.aborted) return;
            if (guide.state === 'prepared') {
              phase = 'The shared guide is ready on this server.';
              monitoring = false;
            } else if (['schedule_failed', 'storage_unavailable'].includes(guide.state) ||
                       index.state === 'storage_unavailable') {
              phase = '';
              throw new Error('guide_preparation_failed');
            } else {
              if (guide.state !== 'building' && index.state !== 'indexing') {
                const view = await api('lineup/current', signal);
                if (signal.aborted) return;
                if (view.state !== 'published' || view.verificationState === 'authorization_required') {
                  lineup = view;
                  monitoring = false;
                  throw new Error('guide_preparation_failed');
                }
              }
              phase = guide.state === 'building' ? 'Preparing the shared guide…' :
                index.state === 'index_failed' ? 'Library indexing was interrupted. The server will retry automatically.' :
                index.state === 'indexing' ? 'Indexing the selected Plex libraries…' : 'Waiting for the server to verify Plex access…';
            }
            return;
          }
          const { requestId } = pending;
          if (pending.state === 'pending') {
            phase = 'Waiting for Plex approval…';
            let result;
            try { result = await api('lineup/consent/poll', signal, { requestId }); }
            catch (error) { if (error.code === 'slow_down') return; throw error; }
            if (signal.aborted || result.state === 'pending') return;
            if (result.state !== 'proof_ready') throw new Error('Invalid Plex approval state');
            pending = { ...pending, state: result.state };
          }
          if (pending.state !== 'verified') {
            phase = 'Verifying access to the selected Plex libraries…';
            render();
            await api('lineup/consent/verify', signal, { requestId, confirm: true });
            if (signal.aborted) return;
            pending = { ...pending, state: 'verified' };
          }
          phase = 'Saving the shared lineup…';
          render();
          const result = await api('lineup/publish', signal, { requestId, confirm: true });
          if (signal.aborted) return;
          lineup = result;
          notify(result, true);
          pending = undefined;
          monitoring = true;
          phase = 'Waiting for the server to verify Plex access…';
        }, false);
        if (current !== visit) return;
        if (!ok) {
          paused = Boolean(pending || monitoring);
          phase = '';
          render();
        } else schedule(pending ? 5000 : approving ? 0 : 10000);
      }, delay);
    }

    async function loadOwnerState(signal) {
      if (!accountToken) return;
      const result = await api('session/plex', signal).catch(() => null);
      if (!signal.aborted && ['unlinked', 'claimable', 'linked', 'lan_required'].includes(result?.state)) ownerState = result.state;
    }

    async function openPlexSession(path, signal) {
      const view = await request(path, signal, undefined, csrf, { accountToken });
      if (signal.aborted) return;
      ownerState = 'linked';
      if (path === 'session/plex/link') return;
      session(view);
      await loadLineup(signal);
      schedule();
      return pending ? cancel : start;
    }

    ownerAction.addEventListener('click', () => {
      const path = ownerState === 'linked' ? 'session/plex' :
        ownerState === 'claimable' ? 'session/plex/claim' : 'session/plex/link';
      void run(signal => openPlexSession(path, signal));
    });

    login.addEventListener('submit', event => {
      event.preventDefault();
      if (!available) return;
      const administratorSecret = secret.value;
      secret.value = '';
      void run(async signal => {
        const view = await api('session', signal, { administratorSecret });
        if (!signal.aborted) {
          session(view);
          await loadLineup(signal);
          schedule();
          return pending ? cancel : start;
        }
      });
    });
    start.addEventListener('click', () => void run(async signal => {
      const draft = await captureDraft();
      if (signal.aborted) return;
      const staged = await api('lineup/stage', signal, { expectedRevision: lineup.configRevision, draft });
      if (signal.aborted) return;
      const consent = await api('lineup/consent/start', signal, { draftId: staged.draftId, allowLanHttp: false });
      if (signal.aborted) return;
      const target = new URL(consent.authorizationUrl);
      if (target.origin !== 'https://app.plex.tv' || target.pathname !== '/auth' || target.username || target.password ||
          target.search || !target.hash.startsWith('#?')) throw new Error('Invalid Plex consent destination');
      const callback = new URL(global.location.pathname, global.location.origin);
      callback.hash = 'sync-plex-return';
      const params = new URLSearchParams(target.hash.slice(2));
      params.set('forwardUrl', callback.href);
      target.hash = '?' + params;
      global.location.assign(target.href);
    }));
    retry.addEventListener('click', () => void run(async signal => {
      await loadLineup(signal);
      if (signal.aborted) return;
      paused = false;
      schedule();
    }));
    cancel.addEventListener('click', () => void run(async signal => {
      const { requestId, draftId } = pending;
      await api('lineup/consent/cancel', signal, { requestId });
      if (signal.aborted) return;
      pending = undefined;
      phase = '';
      paused = false;
      clearTimeout(timer);
      await api('lineup/cancel', signal, { draftId });
      return start;
    }));
    disable.addEventListener('click', () => void run(async signal => {
      const { configRevision, scopeEpoch } = lineup;
      const result = await api('lineup/disable', signal, { configRevision, scopeEpoch, confirm: true });
      if (signal.aborted) return;
      lineup = result;
      notify(result);
      monitoring = paused = false;
      phase = '';
      clearTimeout(timer);
      message.textContent = 'Server sync disabled.';
      return start;
    }));
    code.addEventListener('input', () => {
      approvalMessage.textContent = '';
      render();
    });
    async function submitApproval(signal, path, body) {
      try { return await api(path, signal, body); }
      catch (error) {
        // Only the ingress limiter guarantees this request never reached
        // the approval handler. Never replay a timeout or ambiguous failure.
        if (error.status !== 429 || error.code !== 'too_many_attempts' || signal.aborted) throw error;
        const seconds = error.retryAfter || 60;
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) throw error;
        approvalMessage.textContent = 'Server Sync is busy. Retrying approval in ' + seconds + (seconds === 1 ? ' second…' : ' seconds…');
        await new Promise(resolve => {
          const timeout = setTimeout(done, seconds * 1000);
          function done() {
            clearTimeout(timeout);
            signal.removeEventListener('abort', done);
            resolve();
          }
          signal.addEventListener('abort', done, { once: true });
        });
        signal.throwIfAborted();
        approvalMessage.textContent = 'Retrying TV approval…';
        return api(path, signal, body);
      }
    }

    approval.addEventListener('submit', event => {
      event.preventDefault();
      const enteredCode = normalizeApprovalCode(code.value);
      const httpCode = enteredCode.length === 32;
      if (!enteredCode) {
        approvalMessage.textContent = 'Enter the complete 8- or 32-character code shown on the TV.';
        render();
        return;
      }
      if (httpCode && (!httpOrigin || lineup?.state !== 'published')) {
        approvalMessage.textContent = 'Long setup codes are available when this server has a published lineup and HTTP pairing is enabled.';
        render();
        return;
      }
      void run(async signal => {
        approvingDevice = true;
        approvalMessage.textContent = 'Checking the TV code and approving the device…';
        render();
        if (httpCode) {
          const view = await submitApproval(signal, 'roku/invite', { code: enteredCode.toLowerCase() });
          if (signal.aborted) return;
          if (view.state !== 'registered' || view.origin !== httpOrigin) throw new Error('Invalid HTTP approval response');
          approvalMessage.textContent = 'Setup code accepted. The TV will finish pairing after verifying Plex access.';
        } else {
          const userCode = enteredCode.slice(0, 4) + '-' + enteredCode.slice(4);
          const view = await submitApproval(signal, 'pairing/approve', { userCode });
          if (signal.aborted) return;
          if (view.state !== 'approved') throw new Error('Invalid approval response');
          approvalMessage.textContent = 'Device approved. Continue on the TV.';
        }
        code.value = '';
        return code;
      }, true, approvalMessage);
    });

    return {
      updated(view) {
        if (lineup?.scopeEpoch !== view.scopeEpoch || pending) return;
        lineup = view;
        if (visit) {
          monitoring = true;
          schedule();
          render();
        }
      },
      async show(capture, update, plexAccountToken) {
        captureDraft = capture;
        onLineup = update;
        if (visit) { render(); return; }
        accountToken = plexAccountToken;
        visit = new AbortController();
        const current = visit;
        // The authenticated route rejects an empty probe before parsing a body.
        // The normal status response stays independent of administrator access.
        if (!available) {
          try { await api('lineup/current', current.signal); }
          catch (error) {
            if (current === visit) {
              available = ['admin_authentication_required', 'csrf_required'].includes(error.code);
              if (error.code === 'lan_http_subnet_denied') {
                transportBlocked = 'Server Sync over HTTP is unavailable from this network. Open the HTTPS address, or use the localhost web address on the Docker host. For LAN access, check NOSTALGEX_LAN_HTTP_SUBNETS.';
              } else if (error.code === 'admin_https_required') {
                transportBlocked = 'Open Server Sync over HTTPS or on the server’s localhost address. LAN HTTP administration is disabled on this deployment.';
              } else transportBlocked = '';
              render();
            }
          }
        }
        if (current !== visit || !available) return;
        restoring = true;
        await run(async signal => {
          await loadOwnerState(signal);
          if (signal.aborted) return;
          if (ownerState === 'linked') return openPlexSession('session/plex', signal);
          const view = await api('session/restore', signal);
          if (signal.aborted) return;
          session(view);
          await loadLineup(signal);
        }, false);
        if (current !== visit) return;
        restoring = false;
        render();
        schedule();
      },
      hide() {
        if (!visit) return;
        visit.abort();
        clearTimeout(timer);
        httpOrigin = undefined;
        visit = csrf = lineup = pending = undefined;
        ownerState = accountToken = undefined;
        restoring = busy = approvingDevice = false;
        monitoring = paused = false;
        phase = '';
        secret.value = code.value = message.textContent = approvalMessage.textContent = '';
        render();
      },
    };
  }

  let settings, signingOut, visibility = 0, scannedCode = '', openApproval = false;
  function captureApprovalLink() {
    const prefix = '#approve-tv=';
    if (!global.location.hash.startsWith(prefix) ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return;
    const value = global.location.hash.slice(prefix.length);
    scannedCode = /^(?:[A-Za-z0-9]{8}|[A-Za-z0-9]{32})$/.test(value) ? normalizeApprovalCode(value) : '';
    openApproval = Boolean(scannedCode);
    global.history.replaceState(global.history.state, '', global.location.pathname + global.location.search);
  }
  captureApprovalLink();
  global.NostalgexPairingSettings = Object.freeze({
    async show(capture, update, accountToken) {
      const requested = ++visibility;
      if (signingOut) await signingOut;
      if (requested !== visibility) return;
      if (settings === undefined) settings = mount(global.document.getElementById('cfg-device-pairing'));
      return settings?.show(capture, update, accountToken);
    },
    viewerGuide,
    updated(view) { settings?.updated(view); },
    captureApprovalLink,
    openApprovalLink() {
      const open = openApproval;
      openApproval = false;
      return open;
    },
    returned() {
      if (global.location.hash !== '#sync-plex-return' ||
          global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return false;
      global.history.replaceState(global.history.state, '', global.location.pathname + global.location.search);
      return true;
    },
    hide() { visibility++; settings?.hide(); },
    signOut() {
      visibility++;
      scannedCode = '';
      openApproval = false;
      settings?.hide();
      if (signingOut || global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return;
      const { signal } = new AbortController();
      signingOut = request('session/restore', signal).then(({ csrfToken }) =>
        request('session', signal, undefined, csrfToken, { method: 'DELETE' })).catch(() => {}).finally(() => { signingOut = undefined; });
    },
  });
})(globalThis);
