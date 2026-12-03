# Local administrator and device credential storage

This is a local bootstrap tool and internal persistence API for the next pairing
integration. Default startup accepts no credentials and exposes only status;
[optional administration](SERVER-RUNTIME-ADMIN.md) mounts browser sessions after
explicit ingress configuration and prior bootstrap. Pairing remains unavailable. No media-provider login or access proof
is implemented by this store.
The provider-independent [administrator session adapter](SERVER-ADMIN-SESSIONS.md)
exchanges bootstrap proof for short-lived browser sessions. Protected provider
setup/pairing integration remains pending.

## Administrator bootstrap

Use Node 22 on Linux. Choose private directories outside the repository and web
root, and a new secret file outside the server data directory:

```sh
mkdir -p "$HOME/.local/share/nostalgex-server" "$HOME/.config/nostalgex"
npm run server:admin -- bootstrap \
  --data-dir "$HOME/.local/share/nostalgex-server" \
  --token-file "$HOME/.config/nostalgex/admin.key"
```

The tool creates/reuses the server identity, writes a random administrator secret
to the chosen file with mode 0600, and persists only its hash in
`credentials.json`. It prints a success/failure message, never the token. Do not
paste the secret into source, logs, command arguments, screenshots or handoffs.
Anyone holding it can administer the future service. There is no default
password, anonymous HTTP bootstrap or automatic reset of existing credentials.

Existing state, even invalid state, is never replaced by bootstrap. Existing
secret files are never overwritten. Canonical parent paths are checked so a
symlink alias cannot place the plaintext output inside the shared data directory.
If bootstrap fails after creating the secret file, keep that file private and
inspect the state before retrying; a synced output file or newly created state
may already exist. Do not delete saved credentials as a generic retry step.

This command does not itself configure Compose or start a login service. The
optional administration runtime must be enabled separately. Provision its backend data volume as
UID 1000 and use a separate private secret-output mount. Do not publish the data
or secret directory through nginx, and do not share it with the nginx DAV volume.

## Store contract

`openCredentialStore({ dataDirectory })` requires a valid bootstrapped store and
acquires exclusive access. The returned internal interface provides:

| Method | Responsibility |
|---|---|
| `authenticate(secret)` | Identify a valid administrator or unexpired device. Returns role/ID and device expiry, never hashes or provider scope. |
| `authorizeLibrary(secret, resource)` | Require a valid device credential, unexpired provider-access proof and the existing exact provider/server/principal/library policy. An admin token alone authorizes no provider data. |
| `isAvailable()` / `isAdministratorId(id)` | Internal readiness and current-administrator generation checks for issuance coordination, not authentication endpoints. |
| `issueVerifiedDevice(...)` | Privileged adapter operation after independent provider verification and approval. Persist a scoped credential and pairing replay receipt before returning its one-time secret. Optional trusted synchronous `authorize` rechecks queued authority before writing; coordinator handles post-write invalidation/discard. Not a public enrollment method. |
| `discardIssuedDevice({ deviceId, token })` | Privileged issuance cleanup; remove only the just-issued credential matching both ID and secret, without requiring an administrator secret that may have rotated. |
| `updateVerifiedGrant(...)` | Privileged provider-verifier refresh. Cannot change the provider, server or principal attached to an existing device. |
| `listDevices(adminSecret)` | Administrator-only management metadata, without secrets/hashes/provider scope. |
| `findIssuedDevice(adminSecret, deviceCode)` | Administrator-only lookup of a live pairing receipt to identify/revoke an unclaimed issuance; never returns its token. |
| `revokeDevice(adminSecret, id)` | Administrator-only durable removal. Revoked credentials stay invalid after restart. |
| `rotateAdministrator(adminSecret, newTokenFile)` | Write a new private output file and persist the new hash before success. The old secret stops authenticating; unrelated devices remain paired. |
| `close()` | Stop accepting work, drain accepted writes and release exclusive access. |

Trusted adapters must never populate a grant or proof timestamp directly from a
request body. This API validates shape and timestamps; it cannot establish
provider identity or library rights itself. Authentication/transport/origin
checks still belong at every eventual HTTP boundary. No device token authorizes
administrator methods.

Initial bounds: 64 unexpired devices, 160 live pairing receipts, 8 KiB per grant
and 1 MiB per credential file. Device secrets contain 256 random bits, are stored
as SHA-256 hashes and expire after at most 30 days (shorter issuance is supported).
Administrator secrets are high-entropy bootstrap credentials with explicit
rotation rather than automatic expiry. Browser sessions use the separate bounded
session adapter; do not use an indefinitely lived admin bearer as an implicit session.

Provider proof must expire no later than the device credential, and no more than
one hour after the current verification. That is an initial upper bound, not a
claim that revoked provider access remains acceptable for an hour. The live
provider adapter still needs a permission-change/invalidation policy. Expired
proof denies metadata even when the device credential still authenticates. Only
a fresh, independently verified grant restores read access. Server UTC must be
correct for absolute credential/proof expiry.

## Durability, writer ownership and failures

State is schema-versioned and bound to the persisted server UUID. Opening a
missing, malformed, future-version, oversized, mismatched, symlinked or broadly
readable credential file fails closed without rewriting it. Restore a valid
backup with mode 0600, or diagnose it offline. Identity deletion/rotation is not
a credential recovery operation.

Mutations are queued in one writer, written to a new mode-0600 temporary file,
synced, renamed atomically, and followed by directory sync. Newly issued secrets
are returned only after that succeeds. A persistence failure makes the current
handle unavailable, including authentication; repair/reopen it to read the
authoritative disk state. A failure after rename can be an uncertain commit, so
do not blindly replay operations or assume the old state won.

The writer lease uses a Linux abstract Unix-domain socket keyed by the canonical
data directory. It coordinates cooperating processes within one network
namespace, including an ordinary process crash, without a stale PID file. It is
**not** a distributed/container-replica lock. Run exactly one backend per volume;
do not mount the same data into multiple active containers or administer it from
a different network namespace while the backend owns it. CLI/bootstrap and the
eventual service must follow this ownership rule. No scaling guarantee is made.
[Node documents the kernel-managed abstract socket lifetime](https://nodejs.org/download/release/latest-v20.x/docs/api/net.html#identifying-paths-for-ipc-connections).

## Pairing issuance and replay

Issuance receives the verified grant and the trusted original pairing deadline,
not a new lifetime supplied by a client. The device code is stored only as a
digest in a replay receipt until its deadline. Repeated or concurrent issuance
for the same live pairing code is rejected, even after device revocation.
Expired records/receipts are pruned on successful mutations to keep state bounded.

Raw device tokens are returned once and are not recoverable from their hashes.
If a response is lost after persistence, a retry does not create another valid
token or return the old plaintext. The future pairing adapter must explicitly
handle that outcome, for example by revoking the unclaimed device and starting a
new pairing. It must also coordinate the domain manager's one-use grant
consumption with storage failure, restart and cancellation. The [internal issuance coordinator](SERVER-PAIRING-ADAPTERS.md) now handles
these races and withholds credentials on failed cleanup. HTTP integration and
operational recovery controls remain unimplemented.

The existing pairing manager uses monotonic relative expiry; stored receipts use
UTC Unix seconds. Carry the trusted original deadline across that boundary.
Reconstructing a full new five-minute window from each client poll would extend
expired requests and is not acceptable.

## Verification

```sh
npm run test:server-credentials
npm run test:server-pairing
npm run test:server-mode
```

The credential suite uses temporary fixture secrets and files, local IPC, and a
child process killed to verify lease recovery. It covers restart persistence,
revocation, separate proof/token expiry, rotation, concurrent issuance, bounded
state, invalid-state preservation, file permissions/symlinks, secret-free CLI
output and fail-closed write errors. It runs on Linux and explicitly reports
not-run elsewhere. No live accounts, network pairing or Roku are exercised.


The separate [indexer provisioning/vault adapter](SERVER-INDEXER.md) now retains
server-owned Plex credentials in encrypted state with an external key. Provider
secrets are never added to this hash-only device/administrator store. Its internal
setup and revalidation methods do not enable live authentication routes.
