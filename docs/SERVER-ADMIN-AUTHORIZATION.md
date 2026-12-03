# Administrator authorization for provider work

Provider work can now use a currently authorized browser session without keeping
the bootstrap secret in a session or provider record. The bridge is independent
of Plex: `server/admin-authorization.mjs` works against the credential and session
interfaces. Plex PIN/indexer and pairing adapters accept it through the trusted
`administratorAuthorization` constructor option.

These hooks are not new HTTP endpoints. The optional runtime still mounts only
login/session/logout by default. Separate [provider runtime opt-in](SERVER-PROVIDER-RUNTIME.md)
adds key mounts, revalidation, maintenance and the
[protected provider setup API](SERVER-PROVIDER-SETUP.md). Browser UI and pairing
routes remain pending. Public status stays setup-required with pairing
unavailable and no media capabilities.

## From a request to an internal handle

After selecting an exact supported protected route, use
`createAdminRequestAuthorizer({ ingress, sessions })` from
`server/admin-session-http.mjs`. Its returned function validates browser ingress,
Host/Origin/transport, the expected HttpOnly session cookie and
`X-Nostalgex-CSRF`. Authorization-header fallback is rejected. It returns trusted
connection context and an internal authorization handle before any body is read.
Route-specific JSON schemas and provider access verification remain required.

The handle comes from `sessions.createAuthorization(input)`, which authenticates
the session and checks CSRF. Repeated valid requests for the same session receive
the same frozen, empty object. A private WeakMap associates it with the session
record. Another session, a JSON copy, an asserted administrator ID, a raw session
token or a fabricated object cannot substitute for it. Never serialize the handle,
put it in an API response or accept one from request JSON. Its object identity is
an internal authority boundary, not a client token format.

`sessions.resolveAuthorization(handle)` returns only a current administrator
actor or null. It checks the original session's idle/absolute deadlines, store
availability and administrator generation, without renewing browser activity.
Logout, expiry, rotation, shutdown or a different session manager invalidates the
handle. Background provider work therefore cannot keep a browser session alive.

## Trusted adapter configuration

Construct `createAdministratorAuthorizer({ credentials, sessions })` once and pass
it to `createPlexSignIn`, `createPlexIndexerSetup`, `createPairingService` or
`createPlexPairingAdapters`. All nested adapters in an assembly share the same
authorizer. Its `authenticate(handle)` method returns an immutable internal actor
with administrator ID, session binding and a synchronous `isCurrent()` check.
Those results are trusted internal objects, never caller-asserted identities.

When sessions are supplied, root strings are denied by default. Existing trusted
adapters constructed without an override preserve their root-credential behavior
for compatibility. A legacy actor retains only its administrator generation, not
the supplied root secret. An explicit `allowRootCredentials` option is for trusted
constructor configuration, not a field selectable by an HTTP caller. Future
browser provider routes must use the session-configured authorizer.

No root secret, raw session token or CSRF token is retained in a provider actor.
The session handle and current-check function are themselves privileged internal
references. Do not log or publish actors, handles or provider proofs. No media
provider is selected or authorized merely by creating an administrator actor.

## Rechecks and persistence

- PIN records and independent indexer setup belong to the initiating session.
  Another session of the same administrator cannot poll, cancel or adopt them.
  Provider replies arriving after revocation cannot restore a usable PIN proof.
- The Plex pairing assembly checks the proof's session binding before and after
  verification, so another session cannot approve using that PIN's proof.
- Indexer setup checks current authority after provider work and inside the
  vault's existing before/after persistence checks. If revocation occurs before
  writing, no profile is saved. If it occurs during persistence, the existing
  uncertain-write failure disables the vault and withholds verification; disk
  may have changed. Reopen/recovery and provider revalidation are still necessary.
- Pairing's final approval/denial guard is synchronous after awaited work and
  before changing the domain state. It prevents a logout in the intervening
  microtask from publishing a decision. This optional domain hook preserves
  existing non-session callers; the coordinator always supplies a current check.
- Device issuance carries the approving actor. The credential store's trusted
  synchronous `authorize` callback runs when the serialized mutation starts and
  again after the draft is prepared, immediately before writing. Revocation there
  denies without changing disk. After persistence and before delivery, the
  coordinator rechecks authority and durably discards only that newly issued
  credential if invalidated. Failed discard remains an explicit recovery error;
  it never delivers the raw token. Pairing receipts still support recovery.

All authorization callbacks must be synchronous, fail closed and come from
trusted adapters. Never spread client JSON into constructor or persistence
options. Original request/provider deadlines still apply alongside session
deadlines; no poll or authorization check creates a new five-minute proof window.

A profile successfully committed while authorized remains headless server consent
after browser logout, subject to provider revalidation and scope policy. Already
delivered device credentials likewise have their existing independent lifecycle.
Logout invalidates pending authority; it does not revoke Plex remotely or delete
previously committed configuration/devices. Cancellation after a persistence
decision must not falsely claim rollback. This bridge does not resolve the
separate requirement to bind metadata and device grants to current provider scope.

## Validation

`npm run test:server-admin-authorization` uses real disposable credential/vault
stores and fixture Plex replies. It checks opaque-handle isolation, typed HTTP
request fixtures, mandatory CSRF, no root fallback in session mode, lack of
background idle renewal, session ownership, PIN/indexer invalidation, before/after
vault checks, final approval/denial races, queued issuance and durable discard
across reopen. Existing root-credential suites continue passing unchanged.

No live Plex/Jellyfin/Emby account, new deployed provider endpoint, physical Roku,
TLS certificate or routed network is tested here. Vault lifecycle/refresh are now
provided by the separate provider runtime. Next wire protected provider
selection/consent routes using this bridge and current scope binding.
