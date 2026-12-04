// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Provider-neutral refresh policy. No tokens, provider requests or DTO profiles.
export class ProviderMaintenanceError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
export function createProviderMaintenance({ vault, revalidator, now = () => Math.floor(Date.now() / 1000),
  monotonicNow = () => performance.now() / 1000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let phase = 'verification_required', timer, operation, started = false, stopped = false, closePromise;
  let nextAttempt = null, failures = 0, verifiedGeneration, lastMono = -1, lastUtc = -1, revision = 0;
  function tick() {
    const value = monotonicNow(), utc = now();
    if (!Number.isFinite(value) || value < lastMono || value < 0 || !Number.isSafeInteger(utc) || utc < 0 || utc < lastUtc) {
      phase = 'clock_unavailable'; stopped = true;
      clearTimer(timer); timer = undefined;
      nextAttempt = null;
      vault.invalidateVerification(vault.readForRevalidation()?.generation);
      void revalidator.close().catch(() => {}); // Stop pending publication too.
      return NaN;
    }
    lastMono = value; lastUtc = utc; return value;
  }
  function status() {
    const current = stopped ? lastMono : tick();
    const stored = vault.status();
    let state = phase === 'clock_unavailable' ? phase : stopped ? 'stopped' : !stored.available ? 'storage_unavailable' : !stored.configured ? 'not_configured' : phase;
    if (state === 'verified' && (stored.verificationRequired || !vault.isGeneration(verifiedGeneration))) state = 'verification_required';
    return Object.freeze({ state, verificationRequired: state !== 'verified',
      retryIn: !stopped && nextAttempt !== null ? Math.max(0, Math.ceil(nextAttempt - current)) : null });
  }
  function schedule(seconds, automatic) {
    const time = tick();
    if (stopped) return;
    nextAttempt = time + seconds;
    if (automatic && !stopped) {
      timer = setTimer(() => { timer = undefined; void attempt(); }, seconds * 1000);
      timer?.unref?.();
    }
  }
  function attempt() {
    if (operation) return operation;
    if (!stopped) tick();
    if (stopped) return Promise.resolve(status());
    clearTimer(timer); timer = undefined; nextAttempt = null;
    const stored = vault.status();
    if (!stored.available || !stored.configured) return Promise.resolve(status());
    // Withhold stale verification before yielding, even with an injected adapter.
    vault.invalidateVerification(vault.readForRevalidation()?.generation);
    phase = 'verifying'; verifiedGeneration = undefined;
    const attemptRevision = revision;
    operation = Promise.resolve().then(async () => {
      try {
        const result = await revalidator.revalidate();
        if (stopped || attemptRevision !== revision) return;
        if (!vault.isGeneration(result.generation) || vault.status().verificationRequired) throw new Error('Verification changed');
        phase = 'verified'; verifiedGeneration = result.generation; failures = 0;
        schedule(Math.max(15, Math.min(120, result.verifiedUntil - now() - 30)), true);
      } catch (error) {
        if (stopped || attemptRevision !== revision) return;
        if (!vault.isAvailable()) { phase = 'storage_unavailable'; nextAttempt = null; }
        else if (['provider_auth_failed', 'provider_access_denied'].includes(error.code)) {
          phase = 'authorization_required'; schedule(60, false);
        } else {
          phase = 'provider_unavailable'; failures = Math.min(6, failures + 1);
          schedule(Math.min(300, 15 * 2 ** (failures - 1)), true);
        }
      } finally { operation = undefined; }
    }).then(() => status());
    return operation;
  }
  return Object.freeze({
    start() {
      if (started) return operation || Promise.resolve(status());
      started = true; return attempt();
    },
    status,
    // Trusted setup completion only. A saved, independently verified profile
    // supersedes an older refresh; its late result must not overwrite status.
    configurationChanged({ generation, verifiedUntil }) {
      if (stopped || !vault.isGeneration(generation) || vault.status().verificationRequired
          || !Number.isSafeInteger(verifiedUntil) || verifiedUntil <= now()) throw new ProviderMaintenanceError(503, 'provider_unavailable');
      revision++; clearTimer(timer); timer = undefined; failures = 0;
      verifiedGeneration = generation; phase = 'verified'; started = true;
      schedule(Math.max(15, Math.min(120, verifiedUntil - now() - 30)), true);
    },
    // Canonical publication may require a fresh provider check. Drop the old
    // attempt's authority and give its network calls time to drain.
    configurationInvalidated() {
      if (stopped) return;
      const changed = ++revision;
      clearTimer(timer); timer = undefined; nextAttempt = null; failures = 0;
      phase = 'verification_required'; verifiedGeneration = undefined;
      started = true;
      const restart = () => { if (!stopped && changed === revision) void attempt(); };
      if (operation) void operation.then(restart, restart);
      else restart();
    },
    refresh() {
      if (stopped || !Number.isFinite(tick()) || !vault.isAvailable()) throw new ProviderMaintenanceError(503, 'provider_unavailable');
      if (operation) throw new ProviderMaintenanceError(409, 'provider_verifying');
      if (!vault.status().configured) throw new ProviderMaintenanceError(409, 'provider_not_configured');
      if (nextAttempt !== null && tick() < nextAttempt) throw new ProviderMaintenanceError(429, 'provider_retry_later');
      started = true;
      void attempt();
      return status();
    },
    close() {
      if (!closePromise) {
        stopped = true; clearTimer(timer); timer = undefined; nextAttempt = null;
        vault.invalidateVerification(vault.readForRevalidation()?.generation);
        closePromise = (async () => {
          const results = await Promise.allSettled([revalidator.close(), ...(operation ? [operation] : [])]);
          if (results.some((r) => r.status === 'rejected') || !vault.isAvailable()) throw new ProviderMaintenanceError(503, 'provider_cleanup_required');
        })();
      }
      return closePromise;
    },
  });
}
