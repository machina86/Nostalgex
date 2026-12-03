# Administrator setup page

Open `/admin/` on a configured server origin after locally provisioning and
[enabling administration](SERVER-RUNTIME-ADMIN.md). Enable the separate
[provider runtime](SERVER-PROVIDER-RUNTIME.md) to select Plex access. The default
status-only backend does not serve this page. No first-caller bootstrap or default
password is provided.

Sign in with the locally generated administrator secret. Private LAN HTTP needs
both operator configuration and an acknowledgement before sending the secret.
HTTP is unencrypted; HTTPS uses the existing trusted proxy and certificate rules.
The page clears the password input before sending the request, keeps CSRF only in
memory and uses the HttpOnly, SameSite=Strict session cookie. It writes no secrets
to localStorage or sessionStorage. Browser password-manager behavior is outside
the application's control; the input requests autocomplete off.

Choose **Sign in to Plex** to visit the official Plex consent page in the same
window. [Plex's forwarding flow](https://developer.plex.tv/pms/#section/Authentication) returns to the fixed `/admin/#plex-return` page
on the current server origin. The page removes that marker, restores the HttpOnly
session and asks the backend to resume only the request owned by that session.
It checks the PIN with Plex before reporting sign-in success and listing server
connections. The redirect itself is not evidence of authorization.

No popup, callback credentials or persistent JavaScript storage is used. The PIN,
provider tokens, original request/deadlines and session binding stay on the
backend. Returning after expiry, logout or restart asks for a new sign-in. If you
cancel at Plex or use Back, cancel pending setup on the administrator page before
trying again. After successful sign-in, choose a registered connection and load
its video libraries. A server may advertise Docker, VPN and IPv6 interfaces;
the picker filters/deduplicates them and lists up to eight registered connections.
Private HTTP media connections require a separate acknowledgement. Select libraries, review the
connection and library names, and explicitly confirm before saving. Provider
names are rendered as text, never HTML. Provider tokens remain on the backend.
The controller stays provider-independent; this first interface uses the Plex
adapter. Jellyfin and Emby Server Mode adapters remain pending.

Saved access remains in place until replacement is committed. Cancel abandons
pending setup. Signing out clears local metadata and invalidates the session;
late setup responses cannot reopen the signed-out page. Leaving the page makes a
best-effort cancellation of known pending setup, except for the deliberate Plex
redirect or an in-flight save. Redirected setup keeps its original expiry.
Browser reload restores an existing session without asking for the administrator secret again, until its
idle or absolute deadline. Sessions do not survive backend restart.

The page shows provider status and bounded manual verification cooldowns. Saving
access does not start indexing, enable pairing or publish shared guides. Public
status continues reporting setup required with pairing unavailable.

## Fresh Docker development deployment

Run from this checkout on Linux/WSL. This builds the branch locally; the released
upstream image does not include this setup flow. Use a fresh development project
and an available host port. Do not apply these network settings to an existing
running deployment or initialize its live data volume.

First choose an unused private Docker subnet and a reserved nginx address inside
it. Set the exact origin you will open in your browser, including port. The
bundled proxy serves HTTP; this recipe explicitly opts into private LAN HTTP.
Replace the three placeholder values before continuing:

```bash
export NOSTALGEX_SERVER_SUBNET='CHOOSE_UNUSED_PRIVATE_SUBNET'
export NOSTALGEX_WEB_PROXY_IP='CHOOSE_NGINX_IP_IN_THAT_SUBNET'
export NOSTALGEX_SERVER_ORIGINS='["http://YOUR-SERVER-IP:8080"]'
export NOSTALGEX_ALLOW_LAN_HTTP=on
export NOSTALGEX_PROVIDER_KEY_DIR="$HOME/.local/share/nostalgex-dev/provider-key"
export NOSTALGEX_ADMIN_OUTPUT_DIR="$HOME/.local/share/nostalgex-dev/admin-output"

# Backend runs as UID/GID 1000. These directories stay outside the checkout.
sudo install -d -o 1000 -g 1000 -m 0700 \
  "$NOSTALGEX_PROVIDER_KEY_DIR" "$NOSTALGEX_ADMIN_OUTPUT_DIR"

nxcompose() {
  docker compose -p nostalgex-dev \
    -f docker/compose.yaml -f docker/compose.server.yaml \
    -f docker/compose.admin.yaml -f docker/compose.provider.yaml "$@"
}

nxcompose config --quiet
nxcompose build

# Run each initialization once, before starting the backend.
nxcompose run --rm --no-deps \
  --volume "$NOSTALGEX_ADMIN_OUTPUT_DIR:/bootstrap" \
  nostalgex-server node server/admin.mjs bootstrap \
  --data-dir /data --token-file /bootstrap/administrator.secret

nxcompose run --rm --no-deps \
  --volume "$NOSTALGEX_PROVIDER_KEY_DIR:/key-output" \
  nostalgex-server node server/provider-admin.mjs init \
  --data-dir /data --key-file /key-output/provider.key

nxcompose up -d
nxcompose ps
```

The base Compose file fixes the web container name to `nostalgex` and publishes
port 8080. If either is already occupied, use an override with a distinct container
name and an available port, and set the browser origin to that port. The project
name above separates named volumes and networks, but cannot override those two
base settings by itself.

Open `http://YOUR-SERVER-IP:8080/admin/` using the exact configured origin. Read
`administrator.secret` privately from the chosen output directory and paste its
contents into the administrator password field. Do not paste it into chat, logs,
URLs or environment variables. Accept the HTTP acknowledgement, sign in, then use
**Sign in to Plex**. After Plex authorizes access, return to the page, select a
connection, load libraries, select the desired libraries and confirm the review.
Expected success: **Plex access verified**. No library-item scan starts.

For later restarts, keep the same environment/project and use `nxcompose up -d`;
do not rerun either initialization. Stop with `nxcompose stop`. Keep the backend
data volume and provider key; back them up separately with restricted access.
Never use `down -v` to fix setup failures. If initialization fails, inspect the
existing files privately before retrying, because a partial failure may have
created an output file. See the runtime documents for recovery details.

## Browser and proxy boundary

Only three fixed assets are served, with Host/transport/forwarding validation,
no-store responses, no referrer, nosniff and a restrictive CSP without inline
scripts, remote assets, framing or fallback form submission. API calls use the
same origin. API fetches explicitly use a same-origin referrer policy so Firefox
retains the required Origin header despite the document no-referrer policy.
Cross-origin API requests remain blocked by fetch mode/CSP; document navigation
retains the no-referrer policy. The fixed public administrator document accepts
cross-site top-level returns; asset and API Fetch Metadata checks remain strict. There are no analytics or third-party assets.

Browsers generally omit Origin on same-origin GET requests. The page therefore
uses input-free POST `/api/v1/admin/session/restore` and POST
`/api/v1/admin/provider/status`. Both retain the explicit matching Origin check;
restore requires a valid cookie, and provider status also requires CSRF. Existing
GET contracts remain available to clients that supply Origin. Restore rejects
bodies, queries and other methods.

Bundled nginx proxies `/admin/` to the optional backend. Provider setup requests
have a 35-second read timeout for sequential bounded native-provider calls; other
API requests retain five seconds. Typed backend errors are preserved; nginx
connection/timeouts still return generic server-unavailable responses. Proxy logs are disabled for administrator/API
locations, and the existing 16 KiB API body ceiling remains.

## Verification

- `npm run test:server-admin-ui`: fixed assets, security headers, traversal, Host,
  Origin, forwarding, method and body rejection using a disposable listener.
- `npm run test:server-admin-ui:browser`: actual Chromium or Firefox and actual temporary
  runtime/vault with fixture Plex responses. Covers native Origin, HttpOnly
  cookies, memory-only secrets, consent, HTTP acknowledgement, confirmation,
  malicious provider labels, mobile width, reload and logout during pending work.
  Also checks same-window consent and cross-site return, no referrer, Strict-cookie
  session recovery, no persistent state and logout during delayed start.
- `node scripts/server-mode-docker-smoke.mjs`: packaged assets and protected API reads through
  disposable nginx/backend containers, alongside existing lifecycle regressions.

Run the browser suite with `ADMIN_UI_BROWSER=firefox` for Firefox; the default
is Chromium. CI runs both.

These tests do not establish live Plex/Home/restricted-profile behavior, physical
Roku operation, real TLS or routed network reachability. Device approval and stable
verified-scope binding are still required before the complete live test checkpoint.
