# Pairing contract and access policy

Phase 1B domain foundation, not a live pairing API. `server/pairing.mjs` and
`server/access-policy.mjs` are tested independently. The running service still
exposes only status by default and reports pairing unavailable. Explicit
[administration opt-in](SERVER-RUNTIME-ADMIN.md) adds browser session operations
after local bootstrap. Separate provider opt-in now adds
[independent provider setup](SERVER-PROVIDER-SETUP.md); device pairing stays disabled.
The pairing routes below are proposed integration points. The provider-enabled
runtime includes the protected guide read described here.

## Protected guide read

`POST /api/v1/guide` takes a scope-bound device bearer credential and a JSON
body with `fromSec`, `toSec`, `channelIds` and an optional `cursor`. The
timestamps are UTC seconds. Each request can span up to six hours and 16
channels. A page contains up to 48 authorized airings and returns a
`nextCursor` when more are available. Reuse the same window and channel IDs
for continuation. A stale cursor returns HTTP 409. Guide pages carry the
server clock and an expiry.

The server verifies the device's Plex access before approving a scoped
credential and rechecks the lineup scope through credential delivery. The
existing sign-in proof is consumed by an internal adapter and only the
derived grant and deadline are retained. Public readiness stays at setup required.

### Renew device proof over HTTPS

`POST /api/v1/device/renew` takes the existing scoped device bearer and a
JSON body containing only `accountToken` from the device's existing Plex
sign-in. The endpoint requires HTTPS as established by the trusted ingress.
The bearer can renew after its Plex proof expires as long as the device
credential and lineup scope are still current. A successful reply contains
`validUntil` in UTC seconds. The same credential remains usable and retrying
after a lost reply does not issue a new one.

The backend verifies the Plex account and configured library access again.
Renewal extends the existing grant's deadline without expanding its scope.
Provisioning the device credential and delivering proof for LAN HTTP clients
remain pending.

## Transport decision

Support explicitly enabled LAN HTTP alongside optional trusted HTTPS. Require
an explicit server opt-in and client acknowledgement before sending credentials
over HTTP. Server opt-in is wired for optional administration; device pairing
and its client acknowledgement flow are still pending.

- Trusted HTTPS: validate hostname, expiry and certificate chain. A trusted
  certificate should not cause certificate warnings. Do not automatically accept
  self-signed certificates, disable validation or fall back to HTTP after a TLS
  failure. Certificates can be supplied through a configured TLS ingress; no
  automatic certificate service is included in this slice.
- LAN HTTP: allow a verified private effective peer address only, after opt-in.
  The policy accepts RFC 1918 IPv4, IPv6 ULA and loopback, including mapped IPv4.
  Public, unspecified, multicast and link-local peers are denied. This is a
  deployment boundary, not encryption or proof of identity.
- Routed private networks are supported. The client and server need not be on
  the same subnet or VLAN. HTTP routing and firewall access to the selected TCP
  port are required; direct media playback also needs access to the provider.
  Broadcast discovery may not cross VLANs, so manual URL entry is mandatory.

`transportAllowed` takes trusted connection context, not HTTP headers. An HTTP
adapter must derive TLS from the actual socket or a validated TLS ingress, and
derive the effective peer from the socket or explicitly trusted proxy chain.
Checking only the backend's private Docker peer would incorrectly admit public
traffic forwarded by nginx. Trusting arbitrary `X-Forwarded-For` or
`X-Forwarded-Proto` headers would also bypass the boundary. Configure/validate
ingress trust and strip forged forwarding headers before enabling pairing.
Certificate validation belongs on the client/ingress, not in this address helper.

The internal [ingress adapter](SERVER-INGRESS.md) implements a tested single-hop
boundary with explicit proxy IPs/origins, request limits and browser-origin
checks. nginx overwrites API forwarding headers. The separate
[administrator session adapter](SERVER-ADMIN-SESSIONS.md) is mounted only through
explicit runtime configuration. Protected provider/pairing routes remain pending;
these checks do not enable pairing.

Configured origins, Host validation, CSRF protection for browser administration,
and DNS-rebinding defenses remain HTTP-adapter requirements. A private source
address alone does not make a browser request trustworthy. Status/discovery may
help find a candidate, but neither creates trust or authorizes a connection.
After pairing, bind credentials to the persisted server identity and retain the
chosen URL/transport. A name or IP change must not silently replace that identity.

## Proposed pairing flow

Use the device-code interaction pattern: a secret code stays on the requesting
device, while a short human code is shown on the TV for approval on another
device. This is a custom Nostalgex contract inspired by
[RFC 8628](https://www.rfc-editor.org/rfc/rfc8628), not an OAuth implementation or
a Plex authentication replacement.

| Proposed operation | Boundary |
|---|---|
| `POST /api/v1/pairing/requests` | Validate transport, request size, origin where applicable, start rate/capacity and label. Return a secret device code, human code, expiry and polling interval. Client cannot request a role or library grant. |
| `POST /api/v1/pairing/poll` | Secret code in request body, never URL. Return only pending/approved/denied and polling guidance, not other devices or provider metadata. |
| `POST /api/v1/admin/pairing/approve` | Authenticate an administrator first, show/confirm the TV code and untrusted label safely, then independently resolve provider/library access. Approval alone is not provider-access proof. |
| `POST /api/v1/admin/pairing/deny` | Administrator only; a device cannot deny another request using its human code. |
| `POST /api/v1/pairing/token` | Consume an approved grant once and atomically issue/persist a scoped credential. This operation needs a durable transaction/recovery design before it is wired. |
| Device management/revocation | Administrator only. Revoke a known device credential without rotating the server UUID or unrelated credentials. Device credentials never authorize administration. |

The implemented manager uses 256-bit random device codes and eight-character
human codes, keeps only their SHA-256 digests internally, expires requests after
five monotonic minutes, bounds pending requests and starts to 32 per minute, and
applies polling backoff. Limits are initial domain bounds, not device performance
measurements. HTTP ingress needs its own per-peer/body/connection limits, plus
short-code attempt limits after admin authentication. Default status-only body
rejection is not a JSON pairing parser.

`authorizeAdmin` defaults to deny and `resolveGrant` defaults to no verified
scope. Both callbacks must be supplied by real adapters before deployment. Hook
errors are replaced with generic policy errors rather than leaking provider/auth
messages. If expiry, cancellation, denial or another approval occurs during a
slow provider check, its eventual result cannot revive or overwrite the request.
The device secret is required to consume a grant; the visible human code cannot
retrieve it, and consumption cannot be replayed.

Pending state is intentionally in memory and disappears on restart. The manager
does not issue bearer tokens, write credentials, persist approvals or implement
HTTP authentication. The separate [credential store](SERVER-CREDENTIALS.md) provides local bootstrap
and durable primitives. The internal issuance coordinator now connects the
manager to that store; the HTTP service remains separate and unchanged. It must not be exposed directly as a complete auth system.
In particular, `consume` removes a domain grant; production issuance needs to
coordinate it with durable credential creation and handle a lost response or
failed write explicitly. A restart must never resurrect a consumed request or
revoked credential.

## Provider and library authorization

The scope shape validated by `validateAccessGrant` is:

```text
providerKind: plex | jellyfin | emby
providerServerId: stable provider identity
principalId: independently verified provider user identity
libraryIds: explicit nonempty list of authorized native library IDs
```

Validation checks shape and defensively copies/freezes the scope; it does not
verify a Plex/Jellyfin/Emby account. The `resolveGrant` adapter must independently
establish the principal and library access. The initial
[Plex verifier and issuance coordinator](SERVER-PAIRING-ADAPTERS.md) now implement
that internal boundary with fixture tests. A server-owned PIN proof broker is
connected internally; [independent indexer setup](SERVER-INDEXER.md) also exists
with encrypted persistence and revalidation. Live HTTP integration remains pending. IDs supplied by the TV, a discovered
provider server ID, a device label or a user simply clicking approve are not
sufficient evidence. The Plex client can perform bounded verification calls when supplied a trusted
request-bound proof, but only fixture fetches have been tested. There is no
production sign-in UI or live Plex validation yet. Accepting the common scope format does not establish
headless support or equivalent authorization behavior for all three providers.

After authenticating a device, the future HTTP adapter loads its durable grant
and resolves the requested resource from server-owned metadata. `allowsLibraryRead`
requires an exact match on provider kind, provider server, principal and library.
It denies missing/invalid grants, different principals on the same server and
same-named libraries on different servers. It does not infer access from a channel
number or media key, and cannot establish authentication by itself.

Enforce authorization before metadata serialization, not after a playback error.
For combined guide/config/channel responses, every included library must be
authorized or the response must be deliberately filtered/rebuilt within scope.
Do not return an owner's full lineup simply because some playback items fail
for a restricted account. Revision/cursor caches must be keyed by authorized
scope as well as lineup/revision. Freshness, provider permission changes, revoked
grants and scope revalidation require a defined policy before data endpoints ship.

The server uses its own approved provider login; Roku retains its own playback
login. Do not forward Roku credentials to a discovered server or put provider
tokens into grants, discovery, guide DTOs, URLs or logs. The source of independent
provider-access proof is the separate internal PIN flow, not a capability
claimed by these domain helpers.

## Remaining work before network pairing

1. Local administrator bootstrap now exists; connect it to an authenticated
   admin session boundary. Do not let the first remote caller claim the server.
2. The verifier, PIN broker and independent indexer setup/vault have fixture
   coverage. Connect the verified profile generation and explicit browser
   confirmation; validate real account/profile behavior without exporting device
   playback credentials.
3. The coordinator now connects manager consumption to durable issuance and
   cleanup. Add protected routes and operational recovery controls for lost
   replies or uncertain cleanup before exposing a token endpoint.
4. Connect transport/ingress/origin checks, bounded JSON parsing, request/attempt
   limits, redacted errors and explicit HTTP opt-ins. Test forged forwarding
   headers, public peers and private peers on different subnets.
5. Wire versioned pairing/device routes and the admin UI; retain unavailable
   status until those prerequisites function. Only later enable Roku onboarding.

The minimal public status contract is unchanged. Legacy web settings remain
independent and do not bypass a future authenticated canonical-config service.

## Validation

`npm run test:server-pairing` tests private/routed transport policy, default HTTP
denial, mapped IPv4/IPv6, cross-principal/server/library denial, scope mutation,
default-deny callbacks, secret versus human code, replay, expiry, cancellation,
polling backoff, capacity recovery and races during provider verification.
The suite is part of `npm test` and the existing CI path filters. It uses no
network, credentials or provider accounts. It does not prove ingress security,
durable credential handling, real provider authorization or Roku behavior.

References: [Roku TLS certificates](https://developer.roku.com/dev/docs/ifhttpagent)
and [OWASP REST security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html).
