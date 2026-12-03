# Administrator browser sessions

`server/admin-sessions.mjs` and `server/admin-session-http.mjs` provide an internal
session manager and mountable HTTP adapter. The production entrypoint mounts them
only through [explicit administration configuration](SERVER-RUNTIME-ADMIN.md) and
prior local bootstrap. Default startup still serves status only, and pairing is
unavailable in either mode. Tests use disposable real credential storage and HTTP.

These components have no media-provider dependency. Plex, Jellyfin and Emby
selection belongs in provider adapters; administrator authentication, ingress and
session lifetime do not change with that selection. A valid administrator session
proves no media-provider account or library rights.

## Session lifecycle

`createAdminSessions({ credentials })` uses the existing credential store's
`authenticate`, `isAvailable` and `isAdministratorId` methods. Login requires the
current locally bootstrapped administrator secret. Device credentials and session
tokens cannot create administrator sessions. No first remote caller bootstrap,
default password or automatic reset exists.

The manager creates a fresh random 256-bit session secret, retains its SHA-256
digest and administrator generation in process memory, and drops the supplied
bootstrap secret reference after login. It never stores the bootstrap secret in
a session, returns it in a DTO or writes session state to disk. JavaScript
reference cleanup does not promise secure erasure.

Sessions have a fifteen-minute absolute lifetime and five-minute idle timeout.
Successful authorized activity renews idle time, capped at the original absolute
deadline. Both UTC and monotonic deadlines apply; activity cannot extend the
original lifetime. Backward/invalid clocks disable the manager until recreation.
Administrator rotation invalidates prior sessions on their next check. An
unavailable store clears sessions and denies authentication. Logout removes the
one current session. Process restart loses all sessions, requiring another login;
closing the manager clears records and its process-local CSRF key.

At most 32 live sessions exist. Expired/invalid-generation records are pruned;
new login at capacity is rejected rather than evicting a live session. Keep the
manager and ingress policy alive across requests. Ingress attempt budgets apply
to every session-route attempt, including malformed requests and failed login.

Session checks require the exact original effective origin and encryption mode.
The HTTP adapter obtains these facts from the [ingress policy](SERVER-INGRESS.md),
never from the login body. HTTP still requires explicit LAN opt-in; it is
unencrypted. HTTPS requires a correctly configured trusted TLS boundary and
normal client certificate validation.

## Internal HTTP contract

All three operations use `/api/v1/admin/session`. Every request must pass
`ingress.authorize(request, { browser: true })`, including an explicit matching
Origin and validated Host/transport. There is no CORS grant, query parameter
authentication or administrator Authorization-header fallback.

| Method | Request | Result |
|---|---|---|
| POST | Uncompressed JSON object with exactly `administratorSecret`, in the existing bootstrap-token format | 201, a newly minted HttpOnly session cookie and JSON role/administrator ID/absolute expiry/CSRF token. The root secret is checked after the awaited body read, so concurrent rotation invalidates it. |
| GET | Valid session cookie; no request body | 200, role/administrator ID/absolute expiry/CSRF token. Requires explicit Origin, which browser GET requests generally omit. |
| DELETE | Valid session cookie plus `X-Nostalgex-CSRF`; no request body | 200 `signed_out`, session invalidated and cookie expired. Replays fail authentication. |

Input-free POST `/api/v1/admin/session/restore` returns the same current-session
view as GET, requiring the same explicit matching Origin and cookie. It rejects
queries, request bodies and other methods. The browser page uses it after reload
because same-origin browser GET requests generally omit Origin.

Login uses the bounded JSON reader and strict field allowlist. No other fields
select roles, provider identity, deadlines or session secrets. Login requires
the root proof and same-origin JSON rather than an existing session/CSRF token;
the browser must discard the root input afterward and never persist it in browser
storage. A new login always generates a server-owned secret. Earlier sessions
remain independently valid until logout, rotation, expiry or process restart.

HTTPS cookies use `__Host-nostalgex_admin`, `Secure`, `HttpOnly`, `SameSite=Strict`,
`Path=/` and no Domain. Opted-in HTTP uses a separate `nostalgex_admin` cookie
with the same attributes except Secure and the host prefix. Cookies have browser
session lifetime; the manager independently enforces shorter idle/absolute bounds.
An old HTTP cookie is ignored on HTTPS, allowing an upgrade without accepting
that weaker cookie as authentication. The Secure cookie is required there.
Duplicate expected cookies, malformed session-cookie syntax and unexpected
Secure cookies on HTTP are rejected. HTTP/HTTPS sessions do not transfer.

CSRF tokens are derived using HMAC-SHA-256 from the session digest and a separate
random process-local key. Each session gets a distinct token, returned only by
authenticated same-origin responses. Mutations check the header in constant time.
Missing, malformed or another session's CSRF token is rejected before activity
renews idle time. CSRF proof alone never authenticates a session. The browser
UI keeps this token in memory and reacquires it with POST restore after reload.

All adapter responses are JSON with no-store and nosniff headers. Errors contain
only fixed codes, never supplied credentials, cookies, headers or provider data.
Rejected uploads close the connection; no raw request data is logged. Authentication
failures expire the expected cookie. Internal errors map to a generic 503.

## Integration still required

The optional runtime mounts the adapter after explicit ingress configuration and
local credential provisioning. Separate [provider runtime opt-in](SERVER-PROVIDER-RUNTIME.md)
now supplies key mounts, refresh/revalidation and protected maintenance operations.
[New-consent setup](SERVER-PROVIDER-SETUP.md) and the [browser page](SERVER-ADMIN-UI.md)
are mounted; device pairing remains pending. A public status
response must not become a session or pairing capability claim.

The manager exposes `authorize(input, { mutation: true })` for future protected
mutations. Origin checks and session authentication must also precede each route's
own schema and provider authorization. Recheck the session/generation after
asynchronous work and at persistence/issuance decisions, so logout, expiry or
rotation cannot be bypassed by retaining an earlier result. Returned administrator
IDs are trusted internal results, never evidence accepted from client JSON.

The [administrator authorization bridge](SERVER-ADMIN-AUTHORIZATION.md) now
supplies opaque session handles and current checks to PIN/indexer/pairing adapters.
It requires CSRF when minting an internal handle and rechecks without renewing
browser idle time. Provider setup and maintenance now use this bridge. Do not pass raw
session secrets as root credentials or retain the root secret in a session.
Session authentication grants no metadata access without separately verified scope.

## Validation

`npm run test:server-admin-sessions` uses a disposable real local credential store
and local HTTP server. It covers bootstrap/device/session separation, generation
rotation, rotation during a streamed login, logout/replay, capacity, idle and
absolute deadlines, invalid clocks, origin/transport binding, cookie/header/DTO
handling, CSRF isolation, HTTPS upgrade and restart/unavailable-store behavior.
The HTTPS cookie checks use a trusted-proxy context fixture, not real TLS or a
certificate. No live provider, physical Roku or cross-VLAN deployment is tested.
