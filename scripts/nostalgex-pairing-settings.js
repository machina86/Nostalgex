// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  function mount(panel) {
    if (!panel || global.location.protocol !== 'https:' ||
        global.document.querySelector('meta[name="nostalgex-build"]')?.content !== 'selfhost') return null;

    const $ = name => panel.querySelector(`[data-pair-${name}]`);
    const open = $('open'), controls = $('controls'), login = $('login'), review = $('review');
    const secret = login.querySelector('input'), code = review.querySelector('input');
    const decision = $('decision'), approve = $('approve'), deny = $('deny'), message = $('message'), label = $('label');
    let visit, available = false, expanded = false, busy = false, csrf, reviewed;

    async function api(path, signal, body) {
      const response = await global.fetch('/api/v1/admin/' + path, { method: 'POST', mode: 'same-origin', credentials: 'same-origin',
        cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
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
      review.hidden = !expanded || !csrf;
      decision.hidden = !expanded || !csrf || !reviewed;
      label.textContent = reviewed?.label ?? '';
      for (const element of [open, secret, code, login.querySelector('button'), review.querySelector('button'), approve, deny]) {
        element.disabled = busy;
      }
      approve.disabled ||= reviewed?.state !== 'provider_verified';
    }

    function session(view) {
      if (view.role !== 'admin' || typeof view.csrfToken !== 'string' || !/^nx_csrf_[A-Za-z0-9_-]{43}$/.test(view.csrfToken)) {
        throw new Error('Invalid administrator session');
      }
      csrf = view.csrfToken;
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
          csrf = reviewed = undefined;
          message.textContent = 'Sign in with the server administrator key.';
          focus = secret;
        } else if (error.code === 'provider_access_unverified' || error.code === 'approval_in_progress') {
          reviewed = undefined;
          message.textContent = 'Finish connecting the TV, then review its code again.';
        } else if (error.code === 'invalid_user_code' || error.code === 'authorization_changed' || error.code === 'already_decided') {
          reviewed = undefined;
          message.textContent = 'This pairing request is no longer available. Check the code shown on the TV.';
        } else message.textContent = 'Could not reach device pairing. Try again.';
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
      if (csrf) { render(); code.focus(); return; }
      void run(async signal => {
        const view = await api('session/restore', signal);
        if (!signal.aborted) {
          session(view);
          return code;
        }
      });
    });
    login.addEventListener('submit', event => {
      event.preventDefault();
      const administratorSecret = secret.value;
      secret.value = '';
      void run(async signal => {
        const view = await api('session', signal, { administratorSecret });
        if (!signal.aborted) {
          session(view);
          return code;
        }
      });
    });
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
      async show() {
        if (visit) return;
        visit = new AbortController();
        if (available) { render(); return; }
        const current = visit;
        // The authenticated route rejects an empty probe before parsing a body.
        // The normal status response stays independent of administrator access.
        try { await api('pairing/review', current.signal); }
        catch (error) {
          if (current === visit && ['admin_authentication_required', 'csrf_required'].includes(error.code)) {
            available = true;
            render();
          }
        }
      },
      hide() {
        if (!visit) return;
        visit.abort();
        visit = csrf = reviewed = undefined;
        expanded = busy = false;
        secret.value = code.value = message.textContent = '';
        render();
      },
    };
  }

  let settings;
  global.NostalgexPairingSettings = Object.freeze({
    show() {
      if (settings === undefined) settings = mount(global.document.getElementById('cfg-device-pairing'));
      return settings?.show();
    },
    hide() { settings?.hide(); },
  });
})(globalThis);
