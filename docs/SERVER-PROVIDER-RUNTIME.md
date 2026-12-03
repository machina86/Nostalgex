# Optional provider vault and revalidation runtime

The backend can now own the encrypted provider vault and revalidate its saved
consent without an open browser. This is another explicit opt-in after
[administrator runtime setup](SERVER-RUNTIME-ADMIN.md). It does not enroll a new
provider automatically, index media, pair devices or publish a guide. The
[protected selection/consent API](SERVER-PROVIDER-SETUP.md) now enrolls a profile
after independent sign-in and explicit confirmation through the
[administrator page](SERVER-ADMIN-UI.md).

## Configuration and key provisioning

| Setting | Value |
|---|---|
| `NOSTALGEX_PROVIDER_MODE` | Defaults to `off`; exactly `on` requires administration enabled and a locally initialized vault. Typos fail startup. |
| `NOSTALGEX_PROVIDER_KIND` | Defaults to `plex`. The composition registry currently contains only Plex; unsupported kinds fail rather than silently selecting another provider. Refresh scheduling and HTTP status code do not depend on Plex. |
| `NOSTALGEX_PROVIDER_KEY_FILE` | Required absolute private key-file path, canonically outside the backend data directory. This is a path, never key bytes or a provider token. |

The existing vault reader requires regular, same-UID, single-link mode-0600 files,
no symlink following, correct server identity and authenticated ciphertext. Wrong
or missing keys/state fail startup without reset or regeneration. Configuration is
validated before stores are opened. Startup failure releases acquired store leases.
Disabled provider mode does not open the vault or read the key.

For Docker, add `docker/compose.provider.yaml` after the ordinary, server and admin
files. Set `NOSTALGEX_PROVIDER_KEY_DIR` to an existing private absolute directory
outside the repository, backend data directory and nginx root, owned by backend
UID 1000 with mode 0700. The overlay mounts it only into the backend, read-only at
`/run/nostalgex-provider`; its key file is `provider.key`. The bind configuration
refuses automatic creation of a missing host directory. nginx receives neither
this key nor the backend vault volume.

Stop the backend before local provisioning; do not operate another container on
the same live store. The administrator and vault CLIs obey one-writer ownership,
but their Linux socket leases are not cross-container distributed locks. After
administrator bootstrap, initialize the vault once using a temporary writable
mount of the same private key directory at a different output target:

```sh
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml -f docker/compose.provider.yaml run --rm --no-deps --volume /PRIVATE/KEYDIR:/key-output nostalgex-server node server/provider-admin.mjs init --data-dir /data --key-file /key-output/provider.key
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml -f docker/compose.provider.yaml up --build -d
```

Substitute the chosen absolute directory for `/PRIVATE/KEYDIR`; it must be the
same directory as `NOSTALGEX_PROVIDER_KEY_DIR`. The temporary writable mount is
only for intentional initialization. Normal runtime has only the read-only mount.
The CLI prints no keys/tokens and refuses existing destinations. An uncertain
initialization may leave a key file; preserve and inspect it privately before
retrying. No root or provider credentials belong in environment values, arguments,
logs, handoffs or browser storage. Never hand-edit vault ciphertext or insert a
provider token to bypass the independent consent flow.

Back up the encrypted data and its key separately with restricted access. Both
are required to restore; losing the key makes the ciphertext unusable. A replaced
key does not rotate existing data. Key rotation and remote authorization revocation
remain unimplemented. Encryption does not protect a compromised process/host
holding both data and key.

## Revalidation and scheduling

`server/plex-profile.mjs` extracts the existing headless verifier from independent
setup. Both setup and runtime reuse it. It reads only the saved account, provider
target and library scope; it cannot switch principals or expand the selected
libraries. Plex verification still uses bounded metadata requests, headers-only
tokens, verified origins and normal TLS. No media items are scanned.

`server/provider-maintenance.mjs` is independent of provider protocol. Runtime
selects the revalidation adapter through a registry. This lets future Jellyfin/Emby
adapters reuse the lifecycle without embedding their authentication in the loop.

Startup opens the vault unconfirmed and awaits one revalidation attempt for an
existing profile before listening. An empty vault makes no provider requests.
A failed provider check withholds verification but still allows administrator
login and recovery status. Missing/invalid encrypted storage is a startup error.

Only one refresh runs at a time. Successful checks schedule another after up to
120 seconds, earlier when approaching the proof deadline, with a fifteen-second
minimum. The stored proof still expires after at most five minutes. Beginning a
refresh immediately withholds old verification; failure does not restore it.
Temporary failures retry after 15, 30, 60, 120, 240, then 300 seconds, capped there.
Authentication/access denial stops automatic retries and imposes a sixty-second
cooldown before an administrator may request another check. That check reuses
existing consent; it is not sign-in or permission to save a different account.

Manual refresh cannot bypass a cooldown, start overlapping work or extend old
proof deadlines. Backward/invalid clocks stop maintenance and invalidate current
verification. A poisoned storage handle stops retries and requires diagnosis/reopen.
Shutdown stops timers and provider publication, drains in-flight work, then closes
the vault before credentials. Repeated close calls share completion; cleanup errors
remain visible as generic operational failures.

## Protected maintenance operations

These routes exist only with provider mode enabled. Both require validated browser
ingress, a current administrator session and `X-Nostalgex-CSRF`, including GET.
Neither accepts a body, query credentials, a provider address or scope fields.

| Route | Result |
|---|---|
| GET or input-free POST `/api/v1/admin/provider/status` | 200 with exactly `state`, `verificationRequired` and `retryIn` seconds or null. |
| POST `/api/v1/admin/provider/revalidate` | 202 when a check starts; 409 if unconfigured/already verifying, 429 during cooldown, 503 if unavailable. |

States are `not_configured`, `verification_required`, `verifying`, `verified`,
`provider_unavailable`, `authorization_required`, `storage_unavailable`,
`clock_unavailable` or `stopped`. They contain no provider names, addresses,
account/library IDs, generations, keys or tokens. `retryIn` indicates cooldown or
the next scheduled attempt; authorization failures still require an explicit retry.
Responses are uncached and errors use fixed credential-free codes. Authentication
failure never changes public readiness into a media capability.

Public `/api/v1/status` remains setup-required, ready false, pairing unavailable
and no capabilities even when maintenance reports verified. A verified provider
profile does not yet supply canonical configuration, an index or a bounded guide.
Future pairing/metadata reads must bind current provider scope; generation currently
changes on each refresh, so unchanged-scope refresh needs separate invalidation
semantics from account/library changes before those consumers are wired.

## Validation and limits

`npm run test:server-provider-runtime` covers actual temporary credentials/vault,
fixture Plex replies, deterministic refresh/backoff clocks, revocation/recovery,
single-flight work, stale-profile withholding, shutdown and actual local HTTP
status/CSRF rules. Existing setup/authorization/runtime tests continue passing.

The Docker suite additionally initializes an empty vault/key under UID 1000,
opens it through a separate read-only key volume, exercises protected maintenance
through nginx, checks file ownership/permissions and confirms nginx has no key
mount. It parses the four-file Compose overlay including bind options. These are
disposable resources; test images/cache remain locally.

The browser selection/consent flow is tested with fixture Plex replies. No real
provider account, physical Roku, actual TLS certificate, routed VLAN or production
restore was tested. Next implement stable verified scope binding before
pairing/metadata APIs. This remains short of the complete
interactive Plex/Roku testing checkpoint.
