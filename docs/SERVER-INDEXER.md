# Internal Plex indexer provisioning

This is an internal, fixture-tested setup and persistence layer. The running
server exposes status by default, with pairing unavailable and setup required.
Optional [administration](SERVER-RUNTIME-ADMIN.md) mounts session operations only;
it does not connect provider provisioning or grant indexing access.
The [protected selection/consent API](SERVER-PROVIDER-SETUP.md) now connects
independent sign-in, registered server choices and video-library selection to
encrypted persistence. Browser UI, scans and device onboarding are still pending.
Separate [provider maintenance runtime](SERVER-PROVIDER-RUNTIME.md)
opens the vault and revalidates saved consent with protected status/retry operations.

## Separate indexer consent

`server/plex-indexer.mjs` supplies `createPlexIndexerSetup`. It takes an existing
administrator credential store, provider vault, stable Plex client identifier,
clocks and optional trusted server/library selection. Interactive callers omit
selection, then list resources/libraries through the verified PIN proof. The
selection alone proves no access; completion revalidates account and scope.

`start(adminSecret)` creates an independent five-minute setup request and reuses
`server/plex-signin.mjs` to obtain a strong PIN and official Plex authorization
URL. This is separate from TV pairing. `poll(requestId, adminSecret)` returns
only proof readiness; tokens never appear in those DTOs. An eventual UI must
confirm the setup operation before sending the browser to Plex, then explicitly
complete it after consent. Temporary authorization URLs contain PINs and must
stay private. Roku playback tokens are never accepted by this flow.

`complete(requestId, adminSecret)` obtains the actual principal from Plex's
account response, using the existing UUID/native-ID fallback. It then reuses
`createPlexAccessVerifier` to check that same principal, the selected server's
registered origin, its identity and all selected movie/show libraries. No media
items are scanned. The resource token is used only for PMS library verification;
only the server-owned account token is retained for future resource lookup.

The profile is persisted only after verification, with administrator generation,
original request lifetime and consent checked before and after the durable write.
The completion result includes a generation and verification deadline, not the
provider token, URL, account name or library metadata. Cancellation, expiry,
rotation and shutdown prevent suspended provider calls from approving setup.
The successful post-write authorization check is the decision point. A cancel
after that point reports already-completed instead of claiming it reversed a
committed profile, even if the completion reply is delayed.
Capacity/rate bounds, fixed HTTPS Plex endpoints, private numeric HTTP opt-in,
normal TLS verification, redirect rejection and bounded JSON requests reuse the
existing PIN/verifier policies. HTTP can route across private VLANs; this does
not test firewall rules or discovery.

## Encrypted provider vault

`server/provider-vault.mjs` stores one Plex profile in `provider-vault.json`,
separate from the hash-only `credentials.json` device/administrator store. A
profile contains its verified grant, server origin, client ID, account token,
HTTP policy and verification timestamps. A fresh generation identifies each
successful replacement or clear.

Initialize explicitly from a local shell using **new** destinations:

```sh
npm run server:provider-admin -- init --data-dir /data --key-file /run/private/provider.key
```

This command creates a random 256-bit key and an empty encrypted vault. It
accepts no key/token value in arguments and prints neither. The key must be
outside the canonical data directory, including through parent-directory
symlinks; do not place it in the source checkout or public web root. Initialization
refuses existing state or output files. If initialization stops after creating
the key, preserve it and inspect/recover the failed initialization locally; do
not assume the operation was rolled back or repeatedly generate replacement keys.

Open existing state with `openProviderVault({ dataDirectory, keyFile })`. Missing,
wrong or malformed keys, corrupt/future/oversized state, authentication-tag or
server-identity mismatch all fail closed without regenerating anything. Files
must be regular, owned by the backend's UID, have a single hard link and grant no
group/other permissions; symlinked key/state files are rejected. Generated files
are mode 0600. The key is canonical base64url encoding of 32 random bytes.

Encryption uses Node's AES-256-GCM, a fresh 96-bit random nonce for every write,
and an authentication tag. Associated data binds the schema/purpose and persisted
Nostalgex server UUID. The encrypted payload includes the provider address and
identity as well as the token; the outer envelope exposes only schema, server
UUID, nonce, ciphertext and tag. File size is capped at 64 KiB.

Mutations are queued, written to an exclusive synced temporary file, atomically
renamed and followed by directory sync. Memory/results publish only afterward.
Reads return no usable profile while a write is in progress. A write failure or
authorization change during persistence disables the handle until recovery and
reopen. An uncertain commit can have changed disk state despite an error; never
treat that error as a successful cancellation or retry blindly. Reopening always
requires provider revalidation before a profile becomes usable.

A Linux abstract-socket lease locks the canonical vault directory among
cooperating processes in one network namespace. It is separate from the existing
credential-store lease so the backend can hold both. Deploy exactly one backend
per volume; this is not a distributed lock or multi-replica storage design.

Separate key storage protects a data-volume copy that omits the key. It does not
protect against a compromised backend, host administrator or a backup that
contains both. The key and backend data need separate, access-controlled backup
and restore procedures. Key rotation is not implemented. The optional
[provider runtime overlay](SERVER-PROVIDER-RUNTIME.md) supplies a separate read-only
key directory owned by the backend UID, outside nginx, images/build context and logs.

## Restart and permission lifecycle

`getVerifiedProfile()` is a trusted in-process headless-consumer method. It
returns a frozen snapshot only after verification in the current process and
only until its deadline, at most five minutes. `status()` contains no provider
secrets and reports that verification is required after every reopen.
`readForRevalidation()` may retrieve a stale profile solely for a trusted worker;
never serialize its result or use it directly for metadata/index access.

`setup.revalidate()` is that internal worker entry point. It can only recheck the
existing account/server/library selection using the retained token. It does not
accept a new identity or an expanded scope. It immediately withholds previous
verification, performs the account/resource/identity/library checks and saves a
new generation if the original generation is still current. A failed refresh
leaves the profile unavailable. No new PIN or administrator root token is needed
to revalidate an already consented profile. This method is not an unauthenticated
HTTP route. The provider runtime now supplies scheduling/backoff through the
shared extracted revalidator. Scanner integration remains pending.

`clear({ authorize })` is an internal authorized mutation that persists an empty
encrypted profile. The authorization callback, like `saveVerifiedProfile`, is a
trusted adapter boundary and not proof supplied by an HTTP caller. Local clearing
or cancellation does not revoke Plex authorization remotely or guarantee secure
erasure from JavaScript memory, old filesystem blocks or backups. Plex authorized
device cleanup may be needed. This slice reuses traditional Plex tokens; JWT/key
registration and token refresh are not implemented. Protocol reference:
[Plex authentication documentation](https://developer.plex.tv/pms/).

## Remaining integration

- Mount the tested [ingress](SERVER-INGRESS.md) and
  [administrator session](SERVER-ADMIN-SESSIONS.md) adapters with explicit runtime
  trust configuration, the tested [session authorization hooks](SERVER-ADMIN-AUTHORIZATION.md), a
  browser picker and explicit confirmation. The protected API now exists.
- The separate provider runtime now mounts the key and owns vault revalidation
  and ordered close. Future setup/pairing adapters must drain before stores too.
- Bind pairing, index generations and all future metadata reads to the current
  verified profile generation. Do not retain copied configuration after a profile
  change or use stale grants as proof that an old index is safe for a new account.
- Scheduled revalidation now runs in the opted-in backend. Define device grant
  refresh, current scope binding, revocation and remaining recovery controls
  before exposing metadata.
- Live Plex account/Home/restricted-profile validation and actual Docker/Roku/VLAN
  tests. The initial pairing same-indexer-account guard still applies; no general
  multi-user authorization or profile-switch behavior is claimed.

Run `npm run test:server-indexer` for fixture provider calls and actual temporary
credential/vault persistence. The suite checks encryption/redaction, permissions,
key/state tampering, server binding, restarts, locking, CLI initialization,
independent identity establishment, scope denial and asynchronous invalidation.
