// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  function mount(panel) {
    if (!panel || !['https:', 'http:'].includes(global.location.protocol) ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return null;

    const encrypted = global.location.protocol === 'https:';
    const $ = name => panel.querySelector(`[data-pair-${name}]`);
    const open = $('open'), controls = $('controls'), login = $('login'), review = $('review');
    const secret = login.querySelector('input'), code = review.querySelector('input');
    const decision = $('decision'), approve = $('approve'), deny = $('deny'), message = $('message'), label = $('label');
    const lineupPanel = $('lineup'), lineupState = $('lineup-state'), mediaHttp = $('media-http');
    const start = $('start'), check = $('check'), publish = $('publish'), cancel = $('cancel'), disable = $('disable');
    const status = $('status');
    const localHttp = $('http'), allowHttp = localHttp.querySelector('input');
    let visit, probe, available = false, expanded = false, busy = false, csrf, reviewed, lineup, pending, captureDraft;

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
      controls.hidden = !expanded;
      open.setAttribute('aria-expanded', String(expanded));
      open.textContent = expanded ? 'CLOSE' : 'OPEN';
      login.hidden = !expanded || Boolean(csrf);
      localHttp.hidden = encrypted;
      review.hidden = !expanded || !csrf;
      decision.hidden = review.hidden || !reviewed;
      label.textContent = reviewed?.label ?? '';
      lineupPanel.hidden = !expanded || !csrf || !lineup;
      const saved = lineup?.state === 'published';
      lineupState.textContent = pending ? 'Plex approval for the selected libraries' : saved ? 'Sync lineup saved' : 'Share this Plex lineup';
      start.textContent = saved ? 'UPDATE SYNC LINEUP' : 'ALLOW SYNC';
      start.hidden = mediaHttp.hidden = Boolean(pending);
      check.hidden = pending?.state !== 'pending';
      publish.hidden = !['proof_ready', 'verified'].includes(pending?.state);
      cancel.hidden = !pending;
      disable.hidden = status.hidden = !saved || Boolean(pending);
      for (const element of [open, secret, allowHttp, code, login.querySelector('button'), review.querySelector('button'),
        approve, deny, start, check, publish, cancel, status, disable]) {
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
      if (!signal.aborted) pending = consent.state === 'idle' ? undefined : consent;
    }

    async function run(task) {
      if (busy || !visit || !expanded) return;
      const current = visit;
      busy = true;
      message.textContent = '';
      render();
      let focus;
      try { focus = await task(current.signal); }
      catch (error) {
        if (current !== visit) return;
        if (error.status === 401 || error.code === 'csrf_required') {
          csrf = reviewed = lineup = pending = undefined;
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
          message.textContent = 'The Plex approval expired. Start again from Settings.';
        } else if (error.code === 'lan_http_confirmation_required') {
          message.textContent = 'This Plex source requires LAN HTTP permission. Cancel this request and enable that option to retry.';
        } else if (error.message?.startsWith('plex_') || error.message === 'lineup_selection_changed') {
          message.textContent = 'Check your Plex connection and selected libraries, then try again.';
        } else message.textContent = 'Could not complete this server sync request. Try again.';
      } finally {
        if (current === visit) {
          busy = false;
          render();
          focus?.focus();
        }
      }
    }

    open.addEventListener('click', () => {
      expanded = !expanded;
      if (!expanded) {
        reviewed = undefined;
        code.value = secret.value = message.textContent = '';
        render();
        return;
      }
      void run(async signal => {
        if (!csrf) {
          const view = await api('session/restore', signal);
          if (signal.aborted) return;
          session(view);
        }
        if (!signal.aborted) {
          await loadLineup(signal);
          return pending ? pending.state === 'pending' ? check : publish : start;
        }
      });
    });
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
          return pending ? pending.state === 'pending' ? check : publish : start;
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
    check.addEventListener('click', () => void run(async signal => {
      const { requestId } = pending;
      const result = await api('lineup/consent/poll', signal, { requestId });
      if (signal.aborted) return;
      pending = { ...pending, state: result.state };
      if (result.state === 'pending') message.textContent = 'Approve access in Plex before checking again.';
      return result.state === 'proof_ready' ? publish : check;
    }));
    publish.addEventListener('click', () => void run(async signal => {
      const { requestId } = pending;
      if (pending.state !== 'verified') await api('lineup/consent/verify', signal, { requestId, confirm: true });
      if (signal.aborted) return;
      const result = await api('lineup/publish', signal, { requestId, confirm: true });
      if (signal.aborted) return;
      lineup = result;
      pending = undefined;
      message.textContent = 'Sync lineup saved. Server verification and indexing run in the background.';
      return start;
    }));
    cancel.addEventListener('click', () => void run(async signal => {
      const { requestId, draftId } = pending;
      await api('lineup/consent/cancel', signal, { requestId });
      if (signal.aborted) return;
      pending = undefined;
      await api('lineup/cancel', signal, { draftId });
      return start;
    }));
    disable.addEventListener('click', () => void run(async signal => {
      const { configRevision, scopeEpoch } = lineup;
      const result = await api('lineup/disable', signal, { configRevision, scopeEpoch, confirm: true });
      if (signal.aborted) return;
      lineup = result;
      message.textContent = 'Server sync disabled.';
      return start;
    }));
    status.addEventListener('click', () => void run(async signal => {
      await loadLineup(signal);
      if (signal.aborted || lineup.state !== 'published') return;
      const [index, schedule] = await Promise.all([
        api('lineup/index-status', signal), api('lineup/schedule-status', signal),
      ]);
      if (signal.aborted) return;
      const texts = {
        prepared: 'The server has prepared the shared guide.',
        building: 'The server is scheduling the shared guide.',
        schedule_failed: 'The shared schedule could not be prepared. Check the server and try again.',
        storage_unavailable: 'The server could not read its sync storage.',
      };
      message.textContent = texts[schedule.state] || (index.state === 'indexing' ? 'The server is indexing your selected libraries.' :
        index.state === 'index_failed' ? 'The server could not index the selected libraries. Check Plex access and try again.' :
        lineup.verificationState === 'authorization_required' ? 'Plex access needs approval again.' :
        'The server is waiting to verify Plex access or finish preparing the guide.');
      return status;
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
      show(capture) {
        captureDraft = capture;
        if (visit) return probe;
        visit = new AbortController();
        if (available) { render(); return; }
        const current = visit;
        // The authenticated route rejects an empty probe before parsing a body.
        // The normal status response stays independent of administrator access.
        probe = api('lineup/current', current.signal).catch(error => {
          if (current === visit && ['admin_authentication_required', 'csrf_required'].includes(error.code)) {
            available = true;
            render();
          }
        });
        return probe;
      },
      async resume() {
        const current = visit;
        await probe;
        if (current === visit && available && !expanded) open.click();
      },
      hide() {
        if (!visit) return;
        visit.abort();
        visit = probe = csrf = reviewed = lineup = pending = undefined;
        expanded = busy = false;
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
    resume() { return settings?.resume(); },
    hide() { settings?.hide(); },
  });
})(globalThis);
