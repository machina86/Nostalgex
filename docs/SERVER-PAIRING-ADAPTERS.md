# Plex verification and credential issuance adapters

These are internal adapters with fixture validation. They do not enable pairing
routes or change Roku onboarding. The separately opted-in
[provider setup API](SERVER-PROVIDER-SETUP.md) now connects independent PIN consent
and verified selection to the vault; live account behavior remains untested.
The previously implemented policy and credential modules are now
connected by `server/pairing-service.mjs`; `server/plex-access.mjs` supplies the
Plex verification client. `server/plex-signin.mjs` now acquires request-bound
proofs, and `server/plex-pairing.mjs` connects these internal adapters.

## Plex verification boundary

`createPlexAccessVerifier` takes trusted configuration: Plex server origin,
machine identifier, the indexer's independently established Plex principal,
selected native library IDs and a stable client identifier. It also takes
`getProof(requestId)`, supplied by the server-owned PIN sign-in adapter. That lookup
must return a short-lived record containing the same request ID, an account token
obtained through that separate sign-in, and its original expiry. The verifier
does not accept a token, target URL or account ID from a device's request body.
Do not populate the proof lookup by forwarding Roku's playback credentials.

Pairing requests now have a random `requestId` in addition to device and human
codes. The manager passes that ID to the resolver; labels are display text and
are never used to bind provider proof. The verifier snapshots the proof, rejects
wrong/expired IDs and permits at most a five-minute proof lifetime. Returned
grants carry no provider token, address, username or library title.

For an eligible proof it performs only these metadata/auth requests, following
the existing Roku Plex account/resource conventions:

1. `https://plex.tv/api/v2/user` with the account token. Verify the returned UUID
   (native ID fallback) matches the configured indexer principal.
2. The documented `https://clients.plex.tv/api/v2/resources` endpoint with the account token. Require one matching
   server resource and require the configured origin to be among its connections.
3. `/identity` on that origin without a token. Verify its machine identifier.
4. `/library/sections` using the resource's server-access token. Require every
   configured library to be visible as a movie/show library, matching the existing
   picker types. Missing libraries deny the whole proposed grant.

No items, episodes or collections are scanned. Connections from the resources
response are compared, never followed as arbitrary new targets. Target origins
cannot contain userinfo, paths, query strings or fragments. HTTPS certificate
validation stays enabled. A numeric private HTTP Plex origin requires explicit
LAN HTTP opt-in; DNS-hostname HTTP targets are not supported by this verifier.

Requests send tokens only in headers, reject redirects, time out after five
seconds each, require JSON and cap response bodies at 512 KiB. Authentication
failures, unavailable/malformed providers and denied scope use generic typed
errors; no response bodies, tokens or configured URLs are logged. No TLS bypass,
video proxy, token refresh or browser sign-in UI is introduced. A proof can expire while
requests run, in which case no grant is returned.

The resources host follows the current documented canonical origin so token
requests need no redirect. Existing browser/Roku callers are unchanged.

Protocol references: [Plex API documentation](https://developer.plex.tv/pms/).
The implementation follows the existing account/resources flow. JWT migration
and token refresh remain separate work.

## Server-owned PIN proof acquisition

`createPlexSignIn` takes the credential store, a trusted `requestContext` lookup,
a stable Plex client identifier, and clocks. `start(requestId, adminSecret)`
requires a current administrator and an undecided pairing request. It creates a
strong PIN at the fixed `https://plex.tv/api/v2/pins?strong=true` endpoint, using
the traditional token flow documented by Plex and already used by the existing
clients. It returns an official `https://app.plex.tv/auth` authorization URL,
remaining lifetime and polling interval. It accepts no redirect destination,
provider token, target server or asserted identity from the caller.

An eventual administrator UI must present and explicitly confirm the particular
pairing request before opening that URL. The URL contains a temporary PIN and
must not be logged, sent through discovery or exposed to unauthenticated callers.
Provider consent alone does not approve the pairing. After consent, authenticated
`poll` fetches that PIN ID at the fixed Plex origin, validates the matching ID and
code, and returns only `pending` or `proof_ready` with remaining lifetime. The
account token stays in memory and is available only to the private `getProof`
callback. Proof acquisition does not establish the TV's local playback identity.

There are at most 32 records including provider calls still in flight, and 32
create attempts per monotonic minute, including cancelled/failed attempts.
Provider polls have a five-second minimum interval, one operation per record and
the shared five-second/512 KiB JSON limits. Native PIN expiry and original pairing
UTC/monotonic deadlines cap the lifetime at five minutes; no poll extends it.
Transient poll failures preserve the same PIN and backoff. Cancelled or invalid
in-flight records occupy capacity until their requests finish, preventing a
cancel/start loop from creating unlimited pending work.

Records are checked before and after provider work and on private proof lookup.
Cancellation, denial, expiry, administrator rotation, store failure and shutdown
invalidate local proofs and prevent late responses from restoring them. Expired
or invalid records are removed on subsequent operations, and close clears them.
This clears local references; it neither securely erases JavaScript memory nor
revokes an already-created Plex authorization at Plex. That remote authorization
may require removal through Plex's authorized-device controls. No provider token
is persisted by these adapters, and a process restart loses all pending proofs.

`createPlexPairingAdapters` wires the PIN lookup to access verification and the
pairing coordinator. It checks the proof again after metadata verification, so
sign-in cancellation during a provider call cannot approve the request. It also
closes the pairing coordinator and sign-in broker before the caller closes the
credential store. Its configuration is trusted process input, not an HTTP body.
It still requires an independently authenticated indexer profile; a configuration
string is not evidence of that authentication. No indexer bootstrap/storage or
HTTP administrator session is supplied by this assembly. Independent provisioning
and an encrypted provider vault are implemented separately in
[the indexer adapter](SERVER-INDEXER.md), with fixture validation only.

## Initial same-principal restriction

The initial shared lineup supports only the Plex account used to index it.
A different account is denied even if it sees the same library IDs. Plex can
restrict movies/shows by ratings or labels within a library, so library membership
is insufficient evidence that an owner's indexed metadata is safe for another
user. [Plex access restrictions](https://support.plex.tv/articles/204232573-restricting-the-shares/).

The indexer's principal ID must come from its own authorized sign-in, not from a
TV claim or a copied configuration string. The device must also retain and use
its own provider credentials for playback. Actual Plex/Home/managed-user behavior
has not been validated on a live server; this fixture-tested account check is not
a claim of general multi-user/content-filter authorization. Such profiles require
explicit testing and finer scope/indexing before network pairing is enabled for
them. Jellyfin/Emby proof adapters are not implemented here.

## Pairing coordinator

`createPairingService` owns a bounded manager and request context. It uses the
credential store to authenticate administrators, and calls a trusted
`resolveAccessProof({ requestId, label })` which returns the request-bound grant
and verification expiry. Administrator credentials are not passed to the provider
resolver. Each approval is checked again after asynchronous verification.
Concurrent approvals cannot replace one another's context.

`begin`, `poll`, `approve`, `deny`, `cancel` and `issue` are internal operations,
not an HTTP authorization/parser layer. Polls can additionally report `issuing`.
The coordinator keeps at most 32 records including writes in flight, so consuming
a manager grant does not free an unbounded number of pending writes.

On issuance:

1. Consume the approved manager grant once and reserve its context.
2. Carry the original UTC deadline and remaining monotonic lifetime to storage;
   never restart a five-minute clock from a poll or token request.
3. Persist a credential with the approved administrator ID. The credential store
   checks that ID inside its serialized mutation, so rotation while a write waits
   cannot authorize it using an earlier check.
4. After persistence, recheck cancellation, expiry, provider-proof freshness,
   current administrator identity and credential availability.
5. If invalidated, persistently discard that exact new credential by ID and
   secret before reporting cancellation/denial. Cleanup does not need an old
   administrator token that may already have rotated.
6. Otherwise remove the pending context at the delivery point and return the
   secret once. A cancellation arriving after that point is rejected rather than
   falsely claiming an already-delivered credential was cancelled.

No secret is returned on a failed write, failed recheck or failed cleanup. Failed
cleanup reports an error and the credential handle fails closed; it does not
report successful cancellation. After repair/reopen, an administrator can use the
durable receipt to identify/revoke an unclaimed issuance. That record can exist
after an uncertain commit, but its raw token was never delivered to the device.
Replay never recovers plaintext or creates another credential. Pending request
contexts do not survive a process restart; already issued credentials and receipts
remain in the store.

Shutdown invalidates pending delivery and waits for in-flight cleanup before the
caller closes the store. The coordinator must be closed first. An adapter must
surface cleanup failures for operational recovery, not suppress them as success.

## What is still needed before enabling network pairing

- Connect independent indexer consent/setup to protected routes and explicit browser
  confirmation. Separate [provider runtime](SERVER-PROVIDER-RUNTIME.md) now deploys
  the key and revalidation worker; pairing/index access still needs current scope binding.
- Mount the tested [ingress](SERVER-INGRESS.md) and
  [administrator session](SERVER-ADMIN-SESSIONS.md) adapters with explicit runtime
  proxy/origin configuration and private LAN HTTP opt-in. Connect trusted
  [session authorization hooks](SERVER-ADMIN-AUTHORIZATION.md) without retaining
  the root administrator secret; these hooks are now tested internally.
- Versioned authenticated routes, administrator UI/session handling and visible
  recovery for lost replies or uncertain persistence/cleanup failures.
- Live Plex account/server tests, including managed/restricted profile behavior,
  then Roku integration. This slice makes no physical device/VLAN claims.

Until then `server/index.mjs` does not import these adapters, and `/api/v1/status`
continues reporting pairing unavailable and setup-required readiness.

## Tests

```sh
npm run test:server-plex-access
npm run test:server-plex-signin
npm run test:server-pairing-service
npm run test:server-credentials
npm run test:server-pairing
```

Verification uses fixture fetch responses only, including identity/resource/origin
binding, same-principal scope, unavailable/oversized/malformed/redirecting providers
and secret redaction. Coordinator tests use the actual temporary credential store
and held writes/provider callbacks to exercise races, revocation after restart,
cleanup failure and admin recovery. The PIN suite additionally covers in-flight invalidation, polling backoff, native
expiry, capacity/start-rate bounds, request separation, token redaction and the
assembled PIN-to-durable-issuance flow. No production credentials or media are used.
