# Optional administrator runtime

The backend can now mount the tested administrator login/session/logout adapter.
This is a separate explicit opt-in. The ordinary Server Mode command still
exposes status only. Administration adds the [browser page](SERVER-ADMIN-UI.md);
the additional provider overlay enables Plex selection and consent. Device
pairing, indexing, guides and synchronization remain unavailable.

## Configuration and local provisioning

Use current Node 22 on Linux. Provision an administrator locally using
`server/admin.mjs` as described in [credential storage](SERVER-CREDENTIALS.md).
That creates hash-only `credentials.json` beside `identity.json`, and a new
private root-secret output file outside the data directory. Do not initialize
again on startup. Administration refuses missing, invalid or symlinked state;
it never makes the first remote caller an administrator or resets saved state.

The process reads these settings at startup:

| Setting | Value |
|---|---|
| `NOSTALGEX_SERVER_MODE` | Exactly `on`, as before. |
| `NOSTALGEX_ADMIN_MODE` | Defaults to `off`; exactly `on` mounts session routes. Typos fail startup. |
| `NOSTALGEX_SERVER_DATA_DIR` | Backend's persistent identity/credential directory, default `/data`. |
| `NOSTALGEX_SERVER_ORIGINS` | Required with administration: JSON array of one to sixteen exact public origins including port where needed, for example `["http://nostalgex.example.test:8080"]`. No paths, credentials or wildcards. |
| `NOSTALGEX_TRUSTED_PROXY_ADDRESSES` | JSON array of exact trusted single-hop IPs, default `[]` for a direct connection. No subnet or automatic Docker trust. |
| `NOSTALGEX_PROXY_SOCKET` | Defaults to `off`. Root Compose sets `on` to use its private nginx-to-backend Unix socket in place of the TCP listener and exact proxy IPs. |
| `NOSTALGEX_ALLOW_LAN_HTTP` | Defaults to `off`; exactly `on` explicitly permits private effective HTTP peers. Any configured HTTP origin requires this opt-in. |
| `NOSTALGEX_BROWSER_LOOPBACK_ORIGIN` | Optional exact loopback HTTP origin from `NOSTALGEX_SERVER_ORIGINS`, for a host-loopback-only listener behind a Docker proxy. This lets the browser use its existing Plex sign-in for guide reads when Docker presents a non-loopback peer address. |

All enabled ingress settings are validated before stores are opened. Invalid
configuration fails startup with a generic operational error; values and raw
exceptions are not printed. Disabled administration does not read or acquire
the credential store, preserving existing status-only installations.

For a direct local development server, use a bootstrapped directory and an origin
matching its port, leave trusted proxies empty, and explicitly opt into LAN HTTP.
Never put root secrets or provider tokens in environment variables or arguments.

The manual TCP listener serves HTTP on port 8090. A configured HTTPS origin
requires a trusted proxy to attest peer and protocol. The root Compose
deployment supports an explicitly configured [external TLS
terminator](SERVER-MODE.md#use-an-https-reverse-proxy). See the
[ingress rules](SERVER-INGRESS.md) for the forwarding contract. Public status
remains accessible independently of the protected Host/Origin policy.

## Optional Docker overlay

`docker/compose.admin.yaml` is an additional overlay after `compose.yaml` and
`compose.server.yaml`. It pins nginx to an explicitly chosen private Docker IP
and trusts exactly that IP in the backend. Operators choose an unused subnet
and address so the project does not impose a subnet that could conflict with
their network. The backend still has no published host port.

Set the following nonsecret values in a private deployment environment:

- `NOSTALGEX_SERVER_SUBNET`: an unused private Docker IPv4 subnet.
- `NOSTALGEX_WEB_PROXY_IP`: one reserved nginx IP within that subnet.
- `NOSTALGEX_SERVER_ORIGINS`: JSON array containing the actual browser origin,
  including the host's published port (8080 by default).
- `NOSTALGEX_ALLOW_LAN_HTTP=on`: explicit opt-in for the bundled HTTP deployment.

Use all three files for every command against that deployment:

```sh
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml config
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml build
```

Start with a dedicated development deployment. This overlay changes the default
network's IPAM configuration; applying it to an existing network needs an explicit
network migration, retaining the data volumes. Do not use `down -v` as a workaround
or attempt to operate two backends on one live data volume.

Before the backend starts, create a private host output directory writable by
backend UID 1000, outside the repository and web root. Locally bootstrap into the
same backend volume, mounting that private directory only for the provisioning
command. Substitute its absolute path for `/PRIVATE/OUTPUT`:

```sh
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml run --rm --no-deps --volume /PRIVATE/OUTPUT:/bootstrap nostalgex-server node server/admin.mjs bootstrap --data-dir /data --token-file /bootstrap/administrator.secret
docker compose -f docker/compose.yaml -f docker/compose.server.yaml -f docker/compose.admin.yaml up -d
```

The CLI prints a generic result, never the secret. It refuses existing state or
output rather than overwriting either. An uncertain bootstrap failure may leave
an output file; inspect it privately before any retry. The runtime does not mount
or retain that plaintext output. nginx never receives the backend volume or the
secret file. The separate [provider runtime overlay](SERVER-PROVIDER-RUNTIME.md)
adds the private key mount and vault lifecycle; the administration overlay alone
does not open provider secrets.

The JSON [session contract](SERVER-ADMIN-SESSIONS.md) is available at
`/api/v1/admin/session`: POST login, GET current session and DELETE with CSRF proof
to log out. The [administrator page](SERVER-ADMIN-UI.md) is available at `/admin/`;
POST `/api/v1/admin/session/restore` supports browser reload. Do not paste root secrets into
URLs, shell commands, logs or browser storage. This is not yet the complete
interactive Plex/Roku testing checkpoint.

## Ownership, shutdown and observable status

The runtime owns one credential-store handle and its process-local sessions.
It closes sessions first, stops accepting connections, drains accepted handlers
and closes the credential store last. A five-second deadline closes remaining
HTTP connections. A login body finishing during shutdown cannot create a session.
Repeated close calls share the same completion. Startup/listen/shutdown failures
use generic logs; cleanup failures are reported rather than silently ignored.

Restart keeps the persisted server UUID and administrator proof, but invalidates
all browser sessions. Normal SIGTERM exits release the store. Offline CLI rotation
must follow the existing one-writer rule; do not run a second container against
the active store and assume the namespace-local lock coordinates it.

Public status still reports `setup_required`, `ready: false`, pairing unavailable
and no media capabilities. API location access/error logging is disabled in nginx
so credential-route URLs and rejected query-auth attempts are not recorded there;
static/liveness logging remains unchanged. Do not enable raw API request logging
when deploying credentials.

## Validation and next integration

`npm run test:server-runtime` exercises real runtime HTTP, bootstrapped temporary
storage, disabled/invalid configuration, no remote bootstrap, identity preservation,
store leases, login/logout and shutdown during upload. Existing session and ingress
suites continue testing their detailed policies. The disposable Docker suite now
also exercises the real entrypoint behind nginx, login/CSRF/logout, restart,
credential-free API logs and parsed Compose trust settings. It creates and removes
only test containers/network/volume; local images and build cache remain.

No provider account, physical Roku, actual TLS certificate, external routing or
real network migration was tested. The tested
[session-aware provider authorization hooks](SERVER-ADMIN-AUTHORIZATION.md) are
now available internally. The separate [provider runtime](SERVER-PROVIDER-RUNTIME.md)
now supplies key deployment, startup revalidation and bounded refresh/recovery.
Protected provider setup and its browser UI are now available. Device pairing
and current scope binding remain pending.
