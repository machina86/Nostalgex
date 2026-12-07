# Pairing contract and access policy

The running service exposes status by default and reports pairing unavailable.
Explicit
[administration opt-in](SERVER-RUNTIME-ADMIN.md) adds browser session operations
after local bootstrap. Separate [provider opt-in](SERVER-PROVIDER-SETUP.md)
mounts HTTPS enrollment, renewal and the protected guide. An optional Roku
pairing setting enables manual setup in the regular app.

## Configure the sync lineup in web Settings

Sign in to Plex and select servers and libraries in the normal web tuner.
Open **Settings → Servers & Accounts → Server Sync**. With root Compose, claim
the fresh server using the Plex account you want to administer it. On an
existing deployment, link the Plex account after signing in with the current
administrator key. Settings can open an administrator session from the linked
Plex account on any allowed browser.
**Allow sync** stages your selections and opens Plex consent in the same tab.
The existing tuner sign-in serves playback. Plex consent gives the server
access to build the shared guide when the tuner is closed. Plex may ask you to
sign in if its own site lacks an active session.

After returning, Settings checks Plex approval automatically and shows progress
as the server verifies the selected libraries, saves the lineup, and builds the
shared guide. The pane reports when the guide is ready on the server or when a
step needs attention. **Disable sync** retires the shared lineup.

Root Compose allows browser administration and the shared guide on localhost,
trusted HTTPS, and LAN HTTP from the IPv4 `/24` containing `NOSTALGEX_LAN_IP` by
default. Use `NOSTALGEX_LAN_HTTP_SUBNETS` for a different network or an additional
one. Plex consent takes place on `app.plex.tv`, and the
backend obtains its Plex credential directly from Plex. Root Compose uses
`NOSTALGEX_ALLOW_HTTP_PLEX=on` separately to permit registered private HTTP
connections to Plex. See the [Compose guide](SERVER-MODE.md#use-server-sync-from-another-device).

## Connect the regular Roku app

With the provider Compose overlay, set `NOSTALGEX_ROKU_PAIRING=on` and
configure a trusted HTTPS ingress for the Nostalgex server. The HTTPS status
endpoint advertises Roku pairing when this option is enabled and reports it
available once the shared guide is prepared.

Sign in to Plex and select one Plex server on the Roku. Choose **Enter Server
Address** before the local library scan, or open **Settings → Servers &
Accounts → Server Sync** from an existing standalone guide. Enter the address
of Nostalgex Server, including the HTTPS port when needed, then confirm the
address and approve the TV code in web Settings. The Roku uses its built-in
certificate trust and saves the address and server identity after pairing.
An IPv4 address works when the certificate is trusted and covers that address.
**Continue Standalone** keeps the local library flow available.

### Find servers on the local network

After the provider overlay, add `docker/compose.discovery.yaml`. It publishes
UDP port 8328 for broadcast discovery and advertises the configured HTTPS
origin. If you configure several HTTPS origins, set
`NOSTALGEX_ROKU_DISCOVERY_ORIGIN` to the one that the Roku can reach. When no
servers respond, manual address entry remains available. Broadcasts may not
reach another VLAN or cross the Docker host's networking boundary.

The Roku shows the advertised address and asks the user to confirm it.
Before submitting account proof, the app checks the server identity again
through its certificate-verified HTTPS status endpoint. Protected pairing
for HTTP-only servers remains pending.

## Protected guide read

`POST /api/v1/guide` takes a scope-bound device bearer credential and a JSON
body with `fromSec`, `toSec`, optional `channelIds` and an optional `cursor`.
The timestamps are UTC seconds. Each request can span up to six hours and
16 channels. If `channelIds` is omitted, the server selects up to the first
16 scheduled channels with airings within the device's authorized scope.
Pass `allChannels: true` without `channelIds` to page through the entire
authorized lineup for the requested time window. A page contains up to
48 authorized airings and returns a `nextCursor` when
more are available within the selected window and channels. For continuation,
reuse the same window and channel selection. A stale cursor returns HTTP 409.
Guide pages carry the server clock and an expiry.

The server verifies the device's Plex access before approving a scoped
credential and rechecks the lineup scope through credential delivery. The
existing sign-in proof is consumed by an internal adapter and only the
derived grant and deadline are retained. Public readiness stays at setup required.

After Server Sync publishes a lineup, the regular web guide reads and
plays the published schedule. The browser exchanges its existing Plex
sign-in for a short-lived, read-only guide session when the Plex account
matches the verified publisher. It renews the session automatically,
including after a server restart. This exchange supports HTTPS and
loopback HTTP. On other HTTP origins the tuner uses its local guide.
The browser loads a paged three-hour window and uses its Plex sign-in to
play from the Plex server named in the airing. Roku reads the same
schedule using its own scoped credential.

The web tuner loads artwork directly from the Plex server associated with
each airing. Channel Bundles shows how many channels from each bundle are in
the shared guide window.

Channel, bundle, collection and scheduling edits in web Settings publish
automatically with Server Sync enabled. On HTTPS and loopback HTTP, the
publishing Plex account can make these edits with its existing sign-in.
The browser uses a separate, short-lived editor bearer to read and update
the lineup. Edits carry the current lineup revision so simultaneous
edits cannot silently overwrite each other.
The server reuses its existing Plex index when the edit leaves the
authorized libraries and indexed collections intact. To change which Plex
libraries are shared, use **Update Sync Lineup** to complete the Plex
authorization step. Server Sync setup, library consent, device approval and
disablement still use the administrator session.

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

In the self-hosted web tuner, enter the TV code under
**Settings → Servers & Accounts → Server Sync** and select **Approve**.
The panel restores the administrator session for the current address. On a
root Compose deployment with a linked Plex owner, it can also open a session
using that Plex sign-in. Settings shows progress while the server
checks the code and approves the TV. Approval requires verified Plex proof.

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

On a development host reachable from the test TV, run the launcher from the
repository root. Give it that host’s LAN IPv4 address. It generates a temporary
test certificate, bundles only the public test CA into the diagnostic ZIP,
and starts listeners on TCP ports 38450–38452. The existing Roku request code
uses that CA for the diagnostic and still verifies the server identity. The
second HTTPS origin uses a different port on the same address.

```bash
mkdir -p roku/out
node roku/tests/live/run-sync-transfer.mjs 192.168.1.50 roku/out/nostalgex-transfer-check.zip
```

From WSL, append `--windows` and pass the Windows LAN address to start the
listener using Windows Node.js. The ZIP is still built in the WSL checkout.
Keep the launcher running and use the ZIP from that run. If you restart the
launcher, give it a new ZIP filename and use that new build.

For the different-hostname check, add an existing DNS name for the listener
as the final argument, after `--windows` if used. The generated test certificate
covers both the IPv4 address and the DNS name. The test app connects to the
address first and adds 10 redirect cases that change only the hostname at
the final HTTPS destination. Use a name that resolves to the listener from
the Roku's network.

Open the Roku debug console on port 8085 before uploading the ZIP in the
Development Application Installer. Installing the test app replaces the
current developer sideload, so use a test Roku. No Plex login is needed. A
failed direct control leaves the run inconclusive. Record the Roku OS version
and the `TRANSFER` lines. The listener also reports which markers arrived.

#### Physical Roku result

On the tested Roku, the HTTPS direct control delivered all three synthetic
markers. Both 307 and 308 preserved POST and followed all three redirect
destinations. The Roku console and listener agreed on the destination results.

| Redirect destination | Authorization header | Plex header | JSON proof body |
| --- | --- | --- | --- |
| Same HTTPS origin | Delivered | Delivered | Delivered |
| Second HTTPS origin | Omitted | Delivered | Delivered |
| HTTP listener | Omitted | Delivered | Delivered |

The tested request wrapper is unsuitable for sending plaintext Plex proof
for enrollment or renewal. Verify a transport that rejects redirects before
resending the request, or protect proof so that only the intended backend can
recover it. This run used synthetic data and covered a second HTTPS origin on
the same address at a different port.

#### Test proof held only in Authorization

The test app also runs a second probe with its synthetic proof only in the
standard Authorization header. It tests 301, 302, 303, 307 and 308 against the
same HTTPS origin, a second HTTPS origin, an HTTP destination, and chains
that take a same-origin hop before leaving HTTPS or leaving the original
origin. The console and listener report the method and whether the
destination received the marker.

Capture the `AUTH PROOF` lines through `AUTH PROOF FIXTURE DONE`. The direct
control must pass. Any `authorization=true` at a second HTTPS or HTTP
destination rules out this approach for Plex proof. An inconclusive case
requires a rerun. A clean result is scoped to the tested device, software and
destinations. The enrollment and renewal APIs still use their existing proof
format during this test.

On the tested physical Roku, the direct control passed and all 25
destinations received POST requests. For each of 301, 302, 303, 307 and 308,
the listener observed:

| Redirect path | Authorization marker at final destination |
| --- | --- |
| Same HTTPS origin | Delivered |
| Second HTTPS origin on another port | Omitted |
| HTTP destination | Omitted |
| Same-origin hop, then second HTTPS origin | Omitted |
| Same-origin hop, then HTTP destination | Omitted |

#### Test the HTTPS proof endpoint

The diagnostic listener mounts an opt-in prototype at
`POST /api/v1/pairing/proof-authorization`. It uses the pairing HTTP handler
with a synthetic proof verifier. The request carries the proof in
Authorization alongside the pending pairing device code. The JSON body is
an empty object, so a redirected body carries neither credential. The
endpoint rejects HTTP, cookie and Plex-token headers, and any JSON fields.
Normal Server Mode does not enable this prototype.

Use the diagnostic build with an alternate DNS name and look for
`AUTH PROOF ENDPOINT PASSED` and `AUTH PROOF hostname-*` and
`AUTH PROOF via-hostname-*` results. Any proof marker delivered to the
alternate hostname rules out the Authorization transport. If the alternate
host does not receive the request, its result is inconclusive. HTTP-only
enrollment still needs a separate protected delivery mechanism.

On the tested Roku, the endpoint accepted the synthetic credentials and
every redirect destination received a POST. Authorization arrived at the
five same-origin destinations and was omitted at all 30 other destinations.
That includes all ten direct and chained hostname changes on the same
HTTPS port. The listener agreed with the Roku console.

Before a complete Roku pairing test, carry the pending device code in
Authorization for polling, token issuance, cancellation and recovery as
well. A redirect can still forward a JSON body, and those operations use the
device code to authorize requests. Renewal needs its own protected request
for the scoped device bearer and Plex proof.

#### Test the synthetic pairing lifecycle

The diagnostic fixture also exposes the opt-in
`poll-authorization`, `token-authorization`, `cancel-authorization` and
`recover-authorization` operations. They accept the pairing code in a Bearer
header and require an empty JSON object. Start only sends the test device
label and configured source identifier. The fixture uses the pairing service
with an in-memory credential store and performs the administrator approval
after synthetic proof succeeds.

After the redirect checks, the Roku starts a pairing request, observes
pending and approved states, receives a disposable device token, and
recovers the issuance. It then opens and cancels a separate request. Capture
the `PAIRING` lines through `PAIRING FIXTURE DONE`. The diagnostic never
prints the pairing code, proof contents or issued token. This run exercises
enrollment; renewal and live Plex access need separate tests.

A physical Roku completed all seven lifecycle stages. The listener
confirmed two successful starts, pending and approved polls, synthetic
proof, one-time token issuance, recovery and cancellation. A poll after
cancellation returned 404. This run used fixture approval and an in-memory
credential store.

#### Test HTTPS renewal

The diagnostic exposes an opt-in `POST /api/v1/device/renew-authorization`
prototype. It carries the scoped device token and Plex proof together in
Authorization and requires an empty JSON object. Device authentication and
TLS checks still apply. The normal server does not enable this prototype.

The fixture issues a synthetic device with an expired proof. The Roku tests
rejection of a wrong proof, refresh with valid proof, and a retry using the
same device token. After pairing recovery revokes that token, another
renewal must be rejected. Capture the `RENEWAL` lines through
`RENEWAL FIXTURE DONE`. The fixture uses an in-memory device and simulated
proof. The separate server integration suite exercises the same HTTP
handler against the real scoped-grant update and mocked Plex responses.

A physical Roku completed the renewal fixture. The listener confirmed
403 for the incorrect proof, 200 for refresh and retry, and 401 for the
recovered device token. The retry returned the same proof expiry. The same
run also completed synthetic enrollment, recovery and cancellation.

#### Shared guide with the existing Roku Plex sign-in

On a provisioned Plex Server Mode deployment with a trusted HTTPS origin,
set `NOSTALGEX_ROKU_PAIRING_PREVIEW=on` and restart the backend. The preview
routes require HTTPS at ingress. The public status still reports setup
required while the managed guide client is under development.

From the repository root, build a test-data sideload using the exact
Nostalgex HTTPS origin reachable from the TV:

```bash
mkdir -p roku/out
bash roku/tests/live/stage-pairing-preview.sh "$NOSTALGEX_HTTPS_ORIGIN" roku/out/nostalgex-pairing-preview.zip
```

Sign in to Plex through the normal Roku flow and select one Plex server.
Choose **Connect** before the local library scan and approve the TV code
in the web tuner's **Server Sync** settings. Roku saves the pairing for
the configured HTTPS origin and selected source, and renews Plex access
while it runs. The device credential expires after 30 days or can be
revoked earlier.

The TV guide reads every page for its current window and refreshes it
while open. From the live program, press **Left** to focus the bundle stripe
and **Left** again for the bundle list. Open **Settings** from the top
of the grid or the bundle list to change **Playback & Picture** on the Roku.
Roku streams from Plex using its current sign-in and the airing's offset.
Press **Back** to exit and retain
the pairing. In the guide, press ***** and choose **Disconnect and Use
Standalone** to remove the pairing and resume the usual library setup.
Use an origin you administer and whose certificate the Roku already trusts.

The earlier physical Roku test verified pairing and live Plex playback.
The persistent pairing and bundle navigation need a physical retest.

For an isolated development sideload, the packaging script also accepts a
public test CA as its third argument. Only that preview can use the bundled
CA, and it still verifies the HTTPS endpoint's identity. The Roku deployment
script accepts `--zip /absolute/path/to/the-preview.zip` to install the
prebuilt archive on one configured test device.

References: [Roku TLS certificates](https://developer.roku.com/dev/docs/ifhttpagent)
and [OWASP REST security](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html).
