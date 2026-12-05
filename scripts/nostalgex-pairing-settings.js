// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  function mount(panel) {
    if (!panel || !['https:', 'http:'].includes(global.location.protocol) ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return null;

    const encrypted = global.location.protocol === 'https:';
    const $ = name => panel.querySelector(`[data-pair-${name}]`);
    const login = $('login'), review = $('review');
    const secret = login.querySelector('input'), code = review.querySelector('input');
    const decision = $('decision'), approve = $('approve'), deny = $('deny'), message = $('message'), label = $('label');
    const lineupPanel = $('lineup'), lineupState = $('lineup-state'), mediaHttp = $('media-http'), consentHint = $('consent-hint');
    const start = $('start'), retry = $('retry'), cancel = $('cancel'), disable = $('disable');
    const progress = $('progress'), progressText = $('progress-text'), spinner = $('spinner');
    const localHttp = $('http'), allowHttp = localHttp.querySelector('input');
    let visit, available = false, restoring = false, busy = false, csrf, reviewed, lineup, pending, captureDraft;
    let timer, monitoring = false, paused = false, phase = '';

    async function api(path, signal, body) {
      const response = await global.fetch('/api/v1/admin/' + path, { method: 'POST', mode: 'same-origin', credentials: 'same-origin',
        cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
        signal: AbortSignal.any([signal, AbortSignal.timeout(path === 'lineup/consent/verify' ? 35000 : 8000)]),
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-Nostalgex-CSRF': csrf } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let result;
      try { result = await response.json(); } catch { /* A proxy may return an error page. */ }
      if (!response.ok) throw Object.assign(new Error(), { status: response.status, code: result?.error?.code });
      if (!result || typeof result !== 'object') throw new Error('Invalid pairing response');
      return result;
    }

    function render() {
      panel.hidden = !visit || !available;
      login.hidden = restoring || Boolean(csrf);
      localHttp.hidden = encrypted;
      review.hidden = restoring || !csrf;
      decision.hidden = review.hidden || !reviewed;
      label.textContent = reviewed?.label ?? '';
      lineupPanel.hidden = restoring || !csrf || !lineup;
      const saved = lineup?.state === 'published';
      lineupState.textContent = pending ? 'Plex approval for the selected libraries' : saved ? 'Sync lineup saved' : 'Share this Plex lineup';
      start.textContent = saved ? 'UPDATE SYNC LINEUP' : 'ALLOW SYNC';
      start.hidden = mediaHttp.hidden = Boolean(pending);
      consentHint.hidden = Boolean(pending);
      progress.hidden = !phase;
      if (progressText.textContent !== phase) progressText.textContent = phase;
      spinner.hidden = paused || (!pending && !monitoring);
      retry.hidden = !paused || (!pending && !monitoring);
      cancel.hidden = !pending;
      disable.hidden = !saved || Boolean(pending);
      for (const element of [secret, allowHttp, code, login.querySelector('button'), review.querySelector('button'),
        approve, deny, start, retry, cancel, disable]) {
        element.disabled = busy;
      }
      approve.disabled ||= reviewed?.state !== 'provider_verified';
      login.querySelector('button').disabled ||= !encrypted && !allowHttp.checked;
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
      const consent = await api('lineup/consent/resume', signal);
      if (!signal.aborted) {
        pending = consent.state === 'idle' ? undefined : consent;
        monitoring = view.state === 'published' && !pending;
        phase = pending ? 'Waiting for Plex approval…' : monitoring ? 'Checking shared guide status…' : '';
      }
    }

    async function run(task, moveFocus = true) {
      if (busy || !visit || !available) return false;
      const current = visit;
      busy = true;
      if (moveFocus) message.textContent = '';
      render();
      let focus;
      try {
        focus = await task(current.signal);
        return current === visit;
      }
      catch (error) {
        if (current !== visit) return false;
        if (error.status === 401 || error.code === 'csrf_required') {
          csrf = reviewed = lineup = pending = undefined;
          monitoring = false;
          message.textContent = 'Sign in with the server administrator key.';
          focus = secret;
        } else if (error.code === 'provider_access_unverified' || error.code === 'approval_in_progress') {
          reviewed = undefined;
          message.textContent = 'Finish connecting the TV, then review its code again.';
        } else if (error.code === 'invalid_user_code' || error.code === 'authorization_changed' || error.code === 'already_decided') {
          reviewed = undefined;
          message.textContent = 'This pairing request is no longer available. Check the code shown on the TV.';
        } else if (error.code === 'slow_down') {
          message.textContent = 'Wait a few seconds before checking Plex approval again.';
        } else if (error.status === 410) {
          pending = undefined;
          phase = '';
          message.textContent = 'The Plex approval expired. Start again from Settings.';
        } else if (error.code === 'lan_http_confirmation_required') {
          message.textContent = 'This Plex source requires LAN HTTP permission. Cancel this request and enable that option to retry.';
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
        } else message.textContent = 'Could not complete this server sync request. Try again.';
        return false;
      } finally {
        if (current === visit) {
          busy = false;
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
                       ['index_failed', 'storage_unavailable'].includes(index.state)) {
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

    login.addEventListener('submit', event => {
      event.preventDefault();
      if (!encrypted && !allowHttp.checked) return;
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
    allowHttp.addEventListener('change', render);

    start.addEventListener('click', () => void run(async signal => {
      const allowLanHttp = mediaHttp.querySelector('input').checked;
      const draft = await captureDraft();
      if (signal.aborted) return;
      const staged = await api('lineup/stage', signal, { expectedRevision: lineup.configRevision, draft });
      if (signal.aborted) return;
      const consent = await api('lineup/consent/start', signal, { draftId: staged.draftId, allowLanHttp });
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
      monitoring = paused = false;
      phase = '';
      clearTimeout(timer);
      message.textContent = 'Server sync disabled.';
      return start;
    }));
    code.addEventListener('input', () => {
      reviewed = undefined;
      message.textContent = '';
      render();
    });
    review.addEventListener('submit', event => {
      event.preventDefault();
      const userCode = code.value.trim().toUpperCase();
      reviewed = undefined;
      if (!/^[2-9A-HJ-NP-Z]{4}-?[2-9A-HJ-NP-Z]{4}$/.test(userCode)) {
        message.textContent = 'Enter the eight-character code shown on the TV.';
        render();
        return;
      }
      void run(async signal => {
        const view = await api('pairing/review', signal, { userCode });
        if (signal.aborted) return;
        if (typeof view.label !== 'string' || view.label.length > 64) throw new Error('Invalid device label');
        if (view.state === 'pending' || view.state === 'provider_verified') {
          reviewed = { userCode, label: view.label, state: view.state };
          if (view.state === 'pending') message.textContent = 'Finish connecting the TV, then review its code again.';
          return view.state === 'provider_verified' ? approve : code;
        } else message.textContent = 'This request has already been reviewed.';
      });
    });
    for (const [action, button] of [['approve', approve], ['deny', deny]]) {
      button.addEventListener('click', () => {
        if (!reviewed || (action === 'approve' && reviewed.state !== 'provider_verified')) return;
        const { userCode } = reviewed;
        void run(async signal => {
          await api('pairing/' + action, signal, { userCode });
          if (signal.aborted) return;
          reviewed = undefined;
          code.value = '';
          message.textContent = action === 'approve' ? 'Device approved. Continue on the TV.' : 'Device pairing denied.';
          return code;
        });
      });
    }

    return {
      async show(capture) {
        captureDraft = capture;
        if (visit) return;
        visit = new AbortController();
        const current = visit;
        // The authenticated route rejects an empty probe before parsing a body.
        // The normal status response stays independent of administrator access.
        if (!available) {
          try { await api('lineup/current', current.signal); }
          catch (error) {
            if (current === visit && ['admin_authentication_required', 'csrf_required'].includes(error.code)) available = true;
          }
        }
        if (current !== visit || !available) return;
        restoring = true;
        await run(async signal => {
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
        visit = csrf = reviewed = lineup = pending = undefined;
        restoring = busy = false;
        monitoring = paused = false;
        phase = '';
        allowHttp.checked = mediaHttp.querySelector('input').checked = false;
        secret.value = code.value = message.textContent = '';
        render();
      },
    };
  }

  let settings;
  global.NostalgexPairingSettings = Object.freeze({
    show(capture) {
      if (settings === undefined) settings = mount(global.document.getElementById('cfg-device-pairing'));
      return settings?.show(capture);
    },
    returned() {
      if (global.location.hash !== '#sync-plex-return' ||
          global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return false;
      global.history.replaceState(global.history.state, '', global.location.pathname + global.location.search);
      return true;
    },
    hide() { settings?.hide(); },
  });
})(globalThis);
