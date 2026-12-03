# Server Mode foundation

Experimental: default startup exposes server identity and status only. It does not
index media, pair devices, share a guide or change Roku onboarding. A running
status service always reports `setup_required`, `ready: false` and no capabilities.
The existing browser tuner and shared lineup continue to work independently.

Phase 1B adds tested pairing/access-policy modules without enabling network
pairing. Local administrator bootstrap and durable credential primitives are
also available; see [credential storage](SERVER-CREDENTIALS.md).
The [Plex verification and issuance adapters](SERVER-PAIRING-ADAPTERS.md) connect
those internal modules; network pairing remains disabled.
See [the pairing contract](SERVER-PAIRING.md) for the chosen LAN HTTP
and trusted HTTPS policy, implementation boundaries and remaining adapters.
The [protected ingress](SERVER-INGRESS.md) and
[administrator session](SERVER-ADMIN-SESSIONS.md) adapters now support an
[explicit optional administration runtime](SERVER-RUNTIME-ADMIN.md), requiring
local bootstrap, configured origins and exact proxy trust. Ordinary Compose and
Server Mode startup keep the existing behavior; no provider setup or pairing UI
is enabled. nginx overwrites API forwarding metadata and disables API request logs.
The separately opted-in [provider runtime](SERVER-PROVIDER-RUNTIME.md) owns the
encrypted vault/key lifecycle, revalidation and protected maintenance status/retry.
The [protected setup API](SERVER-PROVIDER-SETUP.md) now supports independent
consent and registered server/library selection. Browser UI, indexing and pairing remain pending.

## Local development

Use a current Node 22.x release, matching CI and Docker. Older 22.x releases can
have outdated timezone data that fails existing weather tests. The backend has no npm dependencies. Give it a persistent
directory outside the source tree:

```sh
NOSTALGEX_SERVER_MODE=on NOSTALGEX_SERVER_DATA_DIR=/tmp/nostalgex-server-dev npm run server:start
curl http://localhost:8090/api/v1/status
npm run test:server-mode
```

`NOSTALGEX_SERVER_MODE` must be exactly `on` to start the backend. Omitted, `off`
and invalid values fail before creating state or opening a listener. The service
binds port 8090; use the Docker private network below for a deployment.
`NOSTALGEX_SERVER_NAME` optionally sets a public display name (1-64 characters,
no control characters); it defaults to `Nostalgex Server`. Do not put private
details or credentials in this name.

## Optional Docker deployment

From the repository root, with working Docker Buildx and Compose plugins:

```sh
docker compose -f docker/compose.yaml -f docker/compose.server.yaml up --build -d
curl http://localhost:8080/api/v1/status
```

The override builds matching local web/backend images. The ordinary published
image does not contain the new nginx routing. It adds `nostalgex-server`, enables
`NOSTALGEX_SERVER_MODE=on` on both services and waits for the backend's HTTP health
check. The backend has no published host port and runs as UID 1000 with a read-only
root filesystem, no Linux capabilities and its own `nostalgex-server-data` volume.
nginx retains UID 101, port 8080, its existing volume and shared-settings behavior.
For a backend bind mount, make its directory writable by UID 1000; do not reuse
the nginx settings directory or make it world-writable.

Starting with only `docker/compose.yaml` leaves Server Mode disabled. To return
to that deployment, remove the override from your Compose command and recreate
the web service; `--remove-orphans` also removes the unused backend container.
Retain its volume if you want the same server identity later. Do not use `down -v`
unless intentionally deleting the deployment's data, including shared settings.

Only the generated `/api/` location uses the backend. DNS is refreshed inside
the Docker network so nginx can reach a recreated sidecar. If it is unavailable,
nginx returns HTTP 503 with `server_unavailable` for API requests; static pages
and `/healthz` still work. `/healthz` is web liveness, not synchronization
readiness. This deployment currently serves plain HTTP as the existing tuner
does. The separate administration overlay introduces browser credentials only
after explicit opt-in and local bootstrap. Media data and pairing remain unavailable.

## Status contract (API v1)

`GET /api/v1/status` and `HEAD /api/v1/status` are public, minimal and uncached.
A GET returns HTTP 200 when the status service is available, even though media
synchronization is not ready:

```json
{
  "service": "nostalgex",
  "apiVersion": 1,
  "server": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "Nostalgex Server"
  },
  "serverTime": 1800000000,
  "readiness": { "state": "setup_required", "ready": false },
  "pairing": { "required": true, "available": false },
  "capabilities": []
}
```

`serverTime` is UTC Unix seconds. The server UUID is persisted independently of
the display name/address. It is an identifier, not proof of trust. A client must
not pair automatically or start scanning because a status response is received.
No channel counts, library metadata, provider endpoints, filesystem paths or
credentials are returned. Configuration, guide and pairing routes do not exist.

Application errors use `{ "error": { "code": "..." } }`: unknown routes/API
versions return 404 `not_found`, query strings on status return 400
`query_not_allowed`, unsupported methods return 405 `method_not_allowed` with
`Allow: GET, HEAD`, request bodies return 413 `body_not_allowed`, and URLs over
1,024 characters return 414 `uri_too_long`. Node limits headers to 8 KiB (431
on overflow), simultaneous connections to 64, requests per socket to 100 and
header/request/keepalive timeouts. nginx adds a 16 KiB request-body ceiling and
short upstream timeouts. Transport/parser/proxy size errors can use their native
HTTP error format; clients must check status before parsing JSON. No CORS access
is granted. Optional administration adds only the separately documented session
operations; status and unknown routes still accept no request bodies.

## Persistent identity

`NOSTALGEX_SERVER_DATA_DIR` defaults to `/data`. `identity.json` contains only
`schemaVersion: 1` and `serverId`. Creation writes a mode-0600 temporary file,
syncs it, atomically links it into place without replacing another initializer's
identity, and syncs the directory. Existing valid identity is reused on restart.
This storage protocol targets the project's Linux filesystem deployment.

Unreadable, oversized, malformed or unsupported-version identity data fails
startup. It is never silently replaced. Restore the volume from backup or inspect
it administratively; intentionally deleting it creates a new server identity on
the next start and will require future paired clients to reconnect. Never expose
the data directory through the static web root. Leftover `.identity-*.tmp` files
after a crash are ignored; no startup cleanup touches other state.

## Validation

```sh
npm run test:server-mode
npm run test:server-settings
npm run build:selfhost
docker build -t nostalgex:ci .
docker build -f docker/server.Dockerfile -t nostalgex-server:ci .
node scripts/server-mode-docker-smoke.mjs
```

The API suite tests concurrent initial identity creation, restart, invalid state
preservation, disabled startup, public response fields, HTTP limits and generated
nginx configuration. The Docker suite creates uniquely named disposable networks,
volumes and containers, tests real nginx/backend routing, identity across container
recreation, backend outage and standalone behavior, then removes its resources.
Local test images and build cache remain. CI runs these checks on relevant changes.
No test in this slice proves physical Roku playback, discovery or cross-device
synchronization.
