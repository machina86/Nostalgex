# Server Mode

## Run the fork with Docker Compose

Save the fork's [Compose file](../compose.yaml) as `compose.yaml` in a deployment
directory. It builds the web tuner and Plex backend from the fork and branch in
`x-nostalgex-source`. For a local checkout, set `NOSTALGEX_BUILD_CONTEXT=.` from
the repository root. The configured branch must exist on the fork for a remote
build. The separate [`docker/compose.yaml`](../docker/compose.yaml) example is
for the standalone web tuner.

This Compose file enables private LAN HTTP pairing and listens on UDP 8328 for
Roku discovery by default. For phones and other browsers, HTTPS can terminate
at an existing reverse proxy. Both the
LAN tuner and loopback administration use port 8080 by default. Copy
[`.env.example`](../.env.example) to `.env` next to `compose.yaml` and set the
Docker host's private LAN IPv4 address.

```dotenv
NOSTALGEX_LAN_IP=192.168.1.20
```

The other Compose variables in the template are optional. Set `NOSTALGEX_LAN_PORT`
to change the port used by the LAN web tuner and Roku sync. Set
`NOSTALGEX_WEB_PORT` to change the localhost web and administration port. Docker
allocates the Compose bridge subnet and assigns both containers addresses. The
web container forwards API requests over a private Unix socket shared with the
backend. A separate discovery service uses the Linux host network to receive
LAN broadcasts on UDP 8328. It advertises the configured LAN address and port
using the public status endpoint.

### First start

Run this from the deployment directory:

```sh
docker compose up -d --build
```

To build from your local checkout, prefix the command with
`NOSTALGEX_BUILD_CONTEXT=.`. Compose provisions the administrator key and
provider vault on first start. The setup service exits after provisioning, then
Compose starts the backend and web tuner.

### Configure Server Sync

Open the web tuner from an allowed LAN browser or use `http://localhost:8080`
on the Docker host with your configured `NOSTALGEX_WEB_PORT`. Sign in with the
Plex account you want to own this server, then open
**Settings → Servers & Accounts → Server Sync** and select
**Make This Plex Account the Owner**. On a fresh deployment, the first verified
Plex account that completes this step becomes the owner. Until you claim it,
any browser on the configured LAN subnets or the Docker host's localhost web
address can claim it.

On an existing installation, sign in with the current administrator key once
before choosing **Make This Plex Account the Owner**. The owner can then sign
in with Plex to manage Server Sync and approve TVs from any allowed browser.
The original key remains available for recovery through the administrator
page. The keys are stored on the Docker host under `NOSTALGEX_KEY_DIR`, which
defaults to `/var/lib/nostalgex`:

```text
/var/lib/nostalgex/
├── admin-output/administrator.secret
└── provider-key/provider.key
```

`docker compose logs nostalgex-init` shows the path after successful setup.
The files are private to UID 1000. If your host account uses another UID, use
an account with permission to read the administrator file on the Docker host.
Enable **Allow Sync** and finish Plex consent. Once the shared guide is
ready, choose the discovered server on Roku and use **Approve TV** in the same
web Settings pane. You can scan the QR code on the Roku with your phone to open
that pane with the TV code filled in. Sign in with the Plex owner account if
prompted, then select **Approve TV**. The phone must be able to reach the selected
server address. You can also type the TV code shown on the Roku.

Discovery needs UDP 8328 allowed on the Docker host's LAN interface. A
broadcast may stay on the Roku's own VLAN. Docker Desktop requires opting
into [host networking](https://docs.docker.com/engine/network/drivers/host/)
for the discovery listener. Enter the hostname or private IP and port manually
when broadcast discovery is unavailable. For example, enter `192.168.1.20:8080`. The Roku
checks HTTPS first, then checks HTTP on a private IPv4 address when the HTTPS
port refuses the connection or responds in plaintext. Confirm the resulting
address before pairing. If the Roku cannot determine why HTTPS failed, a private
IPv4 address can offer **Try LAN HTTP** without retyping it. Entering an
explicit scheme uses only that transport.
An HTTPS certificate error requires correcting the hostname or certificate.

If the Roku is waiting for the shared guide or cannot reconnect, choose
**Change Sync Server**. Select a server from discovery or enter its address,
including the same address if Server Mode was reset there. Confirm to start a
new pairing, or cancel to keep the saved link. **Connect Again** retries the
saved address. **Continue Standalone** on the recovery screen clears the saved
sync link and continues with the existing Plex sign-in.

### Use Server Sync from another device

Open the LAN tuner URL on your phone or computer and sign in with the Plex
account that published the lineup. On an allowed network, the browser loads
the published lineup automatically, without selecting libraries again. Use
the linked Plex owner account for TV approval and Server Sync administration.

Open browsers and paired Rokus check for guide updates about every 25 seconds
when the guide is healthy. After a lineup edit, the server verifies Plex access
and builds a new guide before clients can download it. Clients with a complete
guide use a single request to check whether it has changed. Renewing an
unchanged device grant extends access without forcing a fresh guide download.
Clients keep using the previous guide during a temporary busy response or
access check until its authorized validity expires.

**Playback Information** shows the source video and audio codecs from the
first Plex media version when available. After an upgrade, the server refreshes an
older index once Plex access is verified, even if the index is less than a
day old. The old index stays readable until the scan succeeds. Tune again
after the updated guide arrives to see the new fields. Missing or unrecognized
codecs appear as **Unknown**. These labels
do not identify whether Plex copied or converted the stream. Shared Roku
playback skips the activity tracker, so these labels work without Now Playing
or watch history reports.

On Roku, a program already playing through Plex can finish while the app
refreshes an expired guide in the background. Pressing Back opens the guide
and keeps the program playing in the preview. The **Shared TV guide** bar
above the listings shows update progress and retryable sync errors. If a
temporary failure lasts past the guide's authorized validity, Roku keeps
the guide screen open and hides the expired listings until it can verify
them again. Changing channels or starting the next program requires a fresh
guide. If the server denies access, the Roku returns to Server Sync.

By default, `NOSTALGEX_LAN_HTTP_SUBNETS=auto` allows browser Server Sync from
the IPv4 `/24` containing `NOSTALGEX_LAN_IP`. Set a comma-separated list of
private CIDRs for different network sizes or routed VLANs. For example,
`auto,192.168.50.0/24` adds a second network. Set `off` to keep browser Server
Sync on localhost and HTTPS. Plain browser HTTP sends Plex account proof,
administrator credentials and approval codes without TLS.

The subnet check uses the browser's source address as seen by nginx. Docker
Desktop can replace that address with its bridge gateway, even when a browser
on the Docker host opens its own LAN URL. On the Docker host, use
`http://localhost:8080` (or your `NOSTALGEX_WEB_PORT`) for immediate access.

To enable LAN HTTP in this case, restrict inbound TCP on `NOSTALGEX_LAN_PORT`
to the intended source networks at the host firewall. Check for existing broad
Docker Desktop or port rules that also allow that traffic. Then include the
gateway as an exact `/32` entry. For the default Compose project, find it with
`docker network inspect nostalgex_default --format '{{(index .IPAM.Config 0).Gateway}}'`.
For example, a firewall-filtered gateway of `172.30.248.1` uses
`NOSTALGEX_LAN_HTTP_SUBNETS=auto,172.30.248.1/32`. After saving `.env`, apply the
setting with `docker compose up -d --no-build`. Verify access from an approved
client and verify the firewall blocks an out-of-scope client. The Roku's
encrypted LAN pairing works independently.

### Use an HTTPS reverse proxy

For Caddy or HAProxy, set `NOSTALGEX_PUBLIC_HTTPS_ORIGIN` to the browser’s full
HTTPS origin and `NOSTALGEX_TLS_PROXY_IP` to the proxy’s exact IPv4 address as
seen by the web container. Route the hostname to the LAN web tuner port. For
example, with a Caddy host that can reach the Docker host directly:

```caddyfile
nostalgex.example.com {
    reverse_proxy 192.168.1.20:8080
}
```

The proxy must preserve the public `Host` and overwrite `X-Forwarded-Proto`
and `X-Forwarded-For` with `https` and the client’s single IP address. Keep its
HTTP connection to Nostalgex on a trusted private network. If Docker rewrites
several clients to one shared address, give the proxy a dedicated route or use
a shared Docker network so it has a distinct source address. Open the HTTPS
hostname on your phone to approve TVs. The Roku can use its existing LAN HTTP
address or connect to the HTTPS hostname manually.

If Plex setup needs to save a private HTTP connection, set
`NOSTALGEX_ALLOW_HTTP_PLEX=on` separately. Plex HTTPS remains the default.

### Restarts and updates

Use `docker compose up -d` for regular starts. To update to a newer revision of
the branch, use `docker compose up -d --build`. Keep the original Compose project,
backend volume and key directory together across updates. Use a distinct
absolute `NOSTALGEX_KEY_DIR` outside the source tree for each deployment.
Existing `NOSTALGEX_PROVIDER_KEY_DIR` and `NOSTALGEX_ADMIN_OUTPUT_DIR` values
still override their respective subdirectories, so deployments with keys in
custom locations can keep those settings. Set `NOSTALGEX_ROKU_DISCOVERY=off`
to silence discovery.

Catalog v52 preserves the v50 base lineup. On startup, Server Sync validates a
saved v50 lineup against v52 in memory. Compatible lineups keep their settings,
published slots and pairings. The next saved edit uses v52. If a custom channel
uses a new stock ID (426 through 433), the server reports `catalog_mismatch`
and leaves the saved lineup intact. Resolve the ID conflict before republishing.

THE TELLY is optional. The shared guide uses Plex country tags from films and
shows. An existing index picks up those tags on its next successful refresh
(normally within 24 hours). Titles without tags cannot qualify for this bundle.
The server does not fetch extra country data from TMDB.

When upgrading a deployment that already created the old fixed-subnet
network, replace its Compose file and run `docker compose down` followed by
`docker compose up -d --build` from the same deployment directory and with the
same project name. Leave off `--volumes` so the Plex owner, shared lineup and
Roku pairings survive. Compose creates a new bridge on startup. The old
`NOSTALGEX_WEB_PROXY_IP` setting can be removed. Remove
`NOSTALGEX_SERVER_SUBNET` as well if you are using automatic allocation.

If the setup service fails, run `docker compose logs --tail=20 nostalgex-init`.
Deleting containers in Docker Desktop leaves the named volumes and keys on disk.
Deleting the named volumes also leaves the host key files in place. If you
deleted the volumes for a fresh install, point `NOSTALGEX_KEY_DIR` at a new empty
directory before starting again. Update any individual key directory overrides
too. To recover a previous install, restore the volume that matches its keys.

**Changing `NOSTALGEX_KEY_DIR` to a new empty directory resets Server Mode.**
Compose replaces the saved vault and administrator credential, clears the shared
lineup, guide cache and device pairings, and creates fresh keys. Complete Plex
setup and pair your devices again. Previously generated host key files stay at
their original location. Copy both key folders to the new location before
starting Compose if you want to move your existing setup.

If a key disappears from the same directory, restore it from the deployment's
backup. On an older install, start Compose once with the original provider key so
it can record the current directory before you switch to an empty one. To keep
the original data while testing a fresh setup, run `docker compose down`, then
start with `docker compose -p NAME` and a separate, empty `NOSTALGEX_KEY_DIR`.
If the backend is unhealthy after setup succeeds, check
`docker compose logs --tail=20 nostalgex-server`.

If Docker cannot bind `127.0.0.1:8080`, set `NOSTALGEX_WEB_PORT` to a free port
in `.env` and run Compose again. Roku continues to use `NOSTALGEX_LAN_PORT`.

### Optional custom bridge network

For a deployment that manages Docker address ranges explicitly, save
[`docker/compose.network.yaml`](../docker/compose.network.yaml) as
`compose.network.yaml` alongside the root Compose file. Set
`NOSTALGEX_SERVER_SUBNET` to an unused Docker bridge CIDR in `.env` and include
both files in your Compose commands:

```sh
docker compose -f compose.yaml -f compose.network.yaml up -d --build
```

Docker still assigns container IPs within the selected subnet. Browser access
on routed LANs is controlled separately by `NOSTALGEX_LAN_HTTP_SUBNETS`.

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
local bootstrap, configured origins and exact proxy trust. These lower-level
profiles provide separate development entry points. nginx overwrites API
forwarding metadata and disables API request logs.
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
