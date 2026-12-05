# Pairing contract and access policy

The running service exposes status by default and reports pairing unavailable.
Explicit
[administration opt-in](SERVER-RUNTIME-ADMIN.md) adds browser session operations
after local bootstrap. Separate [provider opt-in](SERVER-PROVIDER-SETUP.md)
mounts HTTPS enrollment, renewal and the protected guide. Roku client onboarding
remains pending.

## Configure the sync lineup in web Settings

Sign in to Plex and select servers and libraries in the normal web tuner.
Open **Settings → Servers & Accounts → Server Sync**. The section restores your
server administrator session and shows the sign-in form if it has expired.
**Allow sync** stages your selections and opens Plex consent in the same tab.
The existing tuner sign-in serves playback. Plex consent gives the server
access to build the shared guide when the tuner is closed. Plex may ask you to
sign in if its own site lacks an active session.

After returning, Settings checks Plex approval automatically and shows progress
as the server verifies the selected libraries, saves the lineup, and builds the
shared guide. The pane reports when the guide is ready on the server or when a
step needs attention. **Disable sync** retires the shared lineup.

On an opted-in LAN HTTP deployment, acknowledge the unencrypted administrator
connection before entering the server key. Plex consent takes place on
`app.plex.tv`, and the backend obtains its Plex credential directly from Plex.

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
Protected proof delivery for LAN HTTP clients remains pending.

## Transport decision

Support explicitly enabled LAN HTTP alongside optional trusted HTTPS. Require
an explicit server opt-in and client acknowledgement before sending credentials
over HTTP. Device enrollment and renewal require HTTPS. Human-code review,
approval and denial can use an opted-in LAN HTTP administrator session.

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

A deployment can serve protected HTTPS enrollment and opted-in LAN HTTP guide
reads from the same backend. Configure both origins for that backend and send
Plex proof only through the trusted HTTPS origin. The HTTP guide accepts the
scope-bound device bearer. An HTTP-only deployment still needs a protected
device proof transport.

The internal [ingress adapter](SERVER-INGRESS.md) implements a tested single-hop
boundary with explicit proxy IPs/origins, request limits and browser-origin
checks. nginx overwrites API forwarding headers. The separate
[administrator session adapter](SERVER-ADMIN-SESSIONS.md) is mounted only through
explicit runtime configuration. HTTPS enrollment reuses that session and its
CSRF protection for review, approval and denial.

Configured origins, Host validation, CSRF protection for browser administration,
and DNS-rebinding defenses remain HTTP-adapter requirements. A private source
address alone does not make a browser request trustworthy. Status/discovery may
help find a candidate, but neither creates trust or authorizes a connection.
After pairing, bind credentials to the persisted server identity and retain the
chosen URL/transport. A name or IP change must not silently replace that identity.

## HTTPS pairing flow

Use the device-code interaction pattern: a secret code stays on the requesting
device, while a short human code is shown on the TV for approval on another
device. This is a custom Nostalgex contract inspired by
[RFC 8628](https://www.rfc-editor.org/rfc/rfc8628), not an OAuth implementation or
a Plex authentication replacement.

| Operation | JSON body and result |
|---|---|
| `POST /api/v1/pairing/requests` | Send `label` and the selected Plex `providerServerId`. Receive `requestId`, `deviceCode`, `userCode`, `expiresIn` and `interval`. |
| `POST /api/v1/pairing/proof` | Send `deviceCode` and the existing Plex sign-in's `accountToken`. The verifier independently checks the account and source before returning `provider_verified`. |
| `POST /api/v1/pairing/poll` | Send `deviceCode`. Receive state and polling interval. |
| `POST /api/v1/admin/pairing/review` | Send `userCode` with the administrator session and CSRF value. Receive the device label, expiry and state. |
| `POST /api/v1/admin/pairing/approve` | Send `userCode` with the administrator session and CSRF value. Approval requires current device proof. |
| `POST /api/v1/admin/pairing/deny` | Send `userCode` with the administrator session and CSRF value. |
| `POST /api/v1/pairing/token` | Send `deviceCode` to consume an approved grant once. Receive `deviceId`, `token` and `expiresAt`. |
| `POST /api/v1/pairing/cancel` | Send `deviceCode` to cancel pending enrollment. |
| `POST /api/v1/pairing/recover` | Send `deviceCode` before the original pairing deadline if the token reply was lost. Retire the issued credential and start a new request. |

The implemented manager uses 256-bit random device codes and eight-character
human codes, keeps only their SHA-256 digests internally, expires requests after
five monotonic minutes, bounds pending requests and starts to 32 per minute, and
applies polling backoff. The HTTP routes also use the existing ingress limits,
bounded JSON parser and no-store replies.

`authorizeAdmin` defaults to deny and `resolveGrant` defaults to no verified
scope. Both callbacks must be supplied by real adapters before deployment. Hook
errors are replaced with generic policy errors rather than leaking provider/auth
messages. If expiry, cancellation, denial or another approval occurs during a
slow provider check, its eventual result cannot revive or overwrite the request.
The device secret is required to consume a grant; the visible human code cannot
retrieve it, and consumption cannot be replayed.

Pending state lives in memory and expires on restart. The coordinator persists
the bearer hash and pairing receipt atomically. A client that loses the token
reply can use its original device code to retire the credential, even after
restart. Recovery is repeatable within the original deadline. Keep the device
code private until the client has saved the bearer or completed recovery.

In the self-hosted web tuner, a signed-in Plex user can review a TV code
under **Settings → Servers & Accounts → Server sync**. That panel restores
the same-origin administrator session or prompts for the existing server
administrator key. Approval appears after review and becomes available when
the device's Plex proof is verified.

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
connected internally for legacy fixtures. [Independent indexer setup](SERVER-INDEXER.md)
uses encrypted persistence and revalidation. IDs supplied by the TV, a discovered
provider server ID, a device label or a user simply clicking approve are not
sufficient evidence. The Plex client can perform bounded verification calls when supplied a trusted
request-bound proof, but only fixture fetches have been tested. There is no
production sign-in UI or live Plex validation yet. Accepting the common scope format does not establish
headless support or equivalent authorization behavior for all three providers.

After authenticating a device, the guide reader loads its durable grant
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

The backend uses its approved Plex login for indexing. The TV keeps its own
Plex login for playback and supplies proof only to the selected trusted
HTTPS pairing endpoint. Provider credentials stay out of grants, discovery,
guide responses, URLs and logs.

## Remaining integration

Wire Roku enrollment and renewal into its existing Plex sign-in and the
pre-scan sync path.
Provide protected Plex proof delivery for LAN HTTP deployments and verify
real Plex, routed networks and physical Roku before enabling public readiness.

## Validation

`npm run test:server-pairing` tests private/routed transport policy, default HTTP
denial, mapped IPv4/IPv6, cross-principal/server/library denial, scope mutation,
default-deny callbacks, secret versus human code, replay, expiry, cancellation,
polling backoff, capacity recovery and races during provider verification.
The suite is part of `npm test` and the existing CI path filters. It uses no
network, credentials or provider accounts. It does not prove ingress security,
durable credential handling, real provider authorization or Roku behavior.

`npm run test:server-pairing-http` exercises enrollment through a simulated
trusted proxy, browser session and real local credential store. It covers
scoped issuance, replay rejection and recovery after a restart.

Run `node scripts/server-pairing-http-smoke.mjs --tls` on Linux with OpenSSL
to exercise certificate-verified TLS enrollment and an opted-in HTTP guide
listener against the same fixture credential store.

### Check redirects on Roku

Use the isolated fixture before sending Plex account credentials from Roku.
It compares a direct HTTPS POST with 307 and 308 redirects to the same HTTPS
origin, a second HTTPS origin and an HTTP listener. Every request uses fake
markers, and the fixture reports which markers reached the destination.

With a certificate the Roku trusts and a bind address reachable from the test
TV, run the fixture on a development host. The optional alternate hostname
must also match the certificate. Without that argument, the second HTTPS
origin uses the same hostname on another port.

```bash
node roku/tests/live/sync-transfer-fixture.mjs "$TLS_HOST" "$BIND_IP" "$TLS_CERT" "$TLS_KEY"
bash roku/tests/live/stage-sync-transfer.sh "$PROBE_ORIGIN" /tmp/nostalgex-transfer-check.zip
```

Use the HTTPS probe origin printed by the listener as `PROBE_ORIGIN`. The
packaging command builds a test-data ZIP locally. Installing it replaces the
Roku's developer sideload, so use a device designated for testing. Inspect the
fixture output and device console. A failed direct control leaves the run
inconclusive. Record the Roku OS version and which markers arrived for each
redirect. No Plex login is needed.

References: [Roku TLS certificates](https://developer.roku.com/dev/docs/ifhttpagent)
and [OWASP REST security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html).
