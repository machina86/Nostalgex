# Server Mode

## Run the fork with Docker Compose

Save the fork's [Compose file](../compose.yaml) as `compose.yaml` in a deployment
directory. It builds the web tuner and Plex backend from the fork and branch in
`x-nostalgex-source`. For a local checkout, set `NOSTALGEX_BUILD_CONTEXT=.` from
the repository root. The configured branch must exist on the fork for a remote
build. The separate [`docker/compose.yaml`](../docker/compose.yaml) example is
for the standalone web tuner.

This Compose file enables private LAN HTTP pairing and publishes UDP 8328 for
Roku discovery by default. HTTPS requires a separate TLS configuration. Both the
LAN tuner and loopback administration use port 8080 by default. Copy
[`.env.example`](../.env.example) to `.env` next to `compose.yaml` and set the
two required variables. Use the Docker host's private LAN IPv4 address and the
absolute path to the chosen key directory.

```dotenv
NOSTALGEX_LAN_IP=192.168.1.20
NOSTALGEX_PROVIDER_KEY_DIR=/var/lib/nostalgex/provider-key
```

The other Compose variables in the template are optional. Set `NOSTALGEX_LAN_PORT`
to change the port used by the LAN web tuner and Roku sync. Set
`NOSTALGEX_WEB_PORT` to change the localhost web and administration port. The web
container forwards API requests on both ports to `nostalgex-server:8090` on the
Docker network. The backend publishes UDP 8328 for Roku discovery.

If `172.30.248.0/24` is already in use, set `NOSTALGEX_SERVER_SUBNET` and an unused
`NOSTALGEX_WEB_PROXY_IP` within it. Keep the private key directory outside the
source tree and separate from the backend data volume.

On a fresh deployment, create the credentials once. Run these commands from the
deployment directory, substituting the provider key path from `.env` if needed:

```sh
sudo install -d -o 1000 -g 1000 -m 0700 /var/lib/nostalgex/provider-key /var/lib/nostalgex/admin-output
docker compose build
docker compose run --rm --no-deps \
  --volume /var/lib/nostalgex/admin-output:/bootstrap \
  nostalgex-server node server/admin.mjs bootstrap \
  --data-dir /data --token-file /bootstrap/administrator.secret
docker compose run --rm --no-deps \
  --volume /var/lib/nostalgex/provider-key:/key-output \
  nostalgex-server node server/provider-admin.mjs init \
  --data-dir /data --key-file /key-output/provider.key
docker compose up -d
```

Open `http://localhost:8080` on the Docker host, or use an SSH tunnel to that
loopback port from your computer. Sign in to the web tuner with Plex, then open
**Settings → Servers & Accounts → Server Sync**. The bootstrap command above
saves the key at `/var/lib/nostalgex/admin-output/administrator.secret` on the
Docker host. If you used a different output mount, look in that directory.
Paste the file contents into **Server administrator key** and select **Sign In**.
Enable **Allow Sync** and finish Plex consent. Once the shared guide is
ready, choose the discovered server on Roku and use **Approve TV** in the same
web Settings pane. Enter the server address manually if the Roku is on a network
that cannot receive the local discovery broadcast.

If the Roku is waiting for the shared guide or cannot reconnect, choose
**Change Sync Server**. Select a server from discovery or enter its address,
including the same address if Server Mode was reset there. Confirm to start a
new pairing, or cancel to keep the saved link. **Connect Again** retries the
saved address. **Continue Standalone** on the recovery screen clears the saved
sync link and continues with the existing Plex sign-in.

Use `docker compose up -d` for regular starts. To update to a newer revision of
the branch, use `docker compose up -d --build`. Keep the volumes and key
directory for restarts. Set `NOSTALGEX_ROKU_DISCOVERY=off` to silence discovery.

## Status-only foundation

The minimal development runtime below exposes server identity and status only.
It always reports `setup_required`, `ready: false` and no capabilities. Use the
fork Compose file above to run the full Plex Server Mode deployment.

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
