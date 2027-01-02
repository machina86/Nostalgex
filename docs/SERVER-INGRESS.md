# Protected HTTP ingress

`server/ingress.mjs` guards the [optional administrator runtime](SERVER-RUNTIME-ADMIN.md)
and future protected routes. Default startup still exposes only public status.
Administration requires explicit opt-in, configured origins/proxies and local
bootstrap; it does not enable pairing. nginx overwrites forwarding metadata in
its optional API location and disables API request logging.

## Trust boundary

Construct `createIngressPolicy` with operator-owned `origins` (one to sixteen
HTTP/HTTPS origins, including the public port), optional `allowLanHttp: true`,
and optional `trustedProxyAddresses` (at most sixteen exact IP addresses).
Root Compose uses `trustedProxySocket` in place of a proxy address list. The
backend listens on a Unix socket inside a named volume that only the backend
and bundled nginx mount. The backend owns the directory, and nginx uses a
read-only volume mount and group permissions to connect. Keep that volume
exclusive to those services. Other deployments can configure exact proxy IPs.
The policy grants no forwarding trust by subnet, DNS name, or wildcard host.

For a direct connection, the actual socket supplies the peer and encryption
state. Any forwarding header is rejected. For the private socket or a trusted proxy IP, require
exactly one `X-Forwarded-For` containing a single IP and one
`X-Forwarded-Proto` containing `http` or `https`. Reject missing values,
duplicates, chains, `Forwarded`, `X-Real-IP` and other `X-Forwarded-*` fields.
IPv6 and IPv4-mapped addresses are canonicalized for trust and attempt limits.

The trusted hop must overwrite those fields, preserve the original Host for
validation, and strip alternative forwarding fields. The bundled nginx does
this using `$remote_addr`, `$scheme` and `$http_host`. Unknown forwarding fields
fail closed at the adapter. Do not enable nginx real-IP rewriting from arbitrary
peers. The optional external HTTPS setup lets nginx attest an original HTTPS
connection only from the configured exact source IP. See
[HTTPS reverse proxy setup](SERVER-MODE.md#use-an-https-reverse-proxy).

HTTP needs explicit server opt-in and a private effective peer, using the
existing transport policy. Routed private subnets/VLANs need not match the
server's subnet. A public peer cannot become private merely because nginx's
backend socket is private. A trusted TLS hop may attest HTTPS; certificate
hostname/chain validation remains the client's responsibility. This adapter
does not implement certificates, TLS bypass or downgrade.

Host plus effective scheme must match a configured origin. If Origin is present,
it must match that same origin, even when another origin is configured. Browser
routes must call `authorize(request, { browser: true })`, which also requires
Origin. Reject cross-site/same-site Fetch Metadata, null origins and malformed
origins. Native device requests may omit Origin. No CORS headers are granted.
Origin checks are one layer: future browser session routes still need session
authentication and CSRF protection; cookie presence must never select a less
strict route. Ingress authorization is not administrator/device authentication
or provider/library authorization.

## Resource limits and route integration

Every authorization attempt consumes a monotonic fixed-window budget, including
failures. Each policy allows 120 requests globally per minute and normally
30 per socket peer. Guide page reads on the trusted Unix socket can use the
full 120 because all browsers share that socket and a single window can
span 64 pages. Sign-in and approval limits stay at 30 per peer.
A proxy's clients share its socket-peer budget. Up to 120 peer records are kept.
Live entries are never evicted to admit new peers. IPv6 spelling changes and mapped
IPv4 cannot reset a peer budget. Backward/invalid clocks fail closed. These are
conservative starting bounds for sensitive route classes, not measured client
polling budgets or a distributed denial-of-service defense. Keep a policy alive
across requests. Do not construct it inside a handler.

The bundled runtime keeps separate budgets for control requests (including
login, session creation and TV approval), guide page reads, Roku HTTP
challenges and Roku HTTP exchanges. All clients behind the same proxy still
share each budget. LAN Roku guide reads inside an exchange count against
the exchange budget.

Each guide request checks current library access and the schedule version.
A scan can collect metadata for up to 16 pages at once. The process reuses
up to 4,096 projected items for 60 seconds, keyed by server, library and
item ID. A change to the schedule generation, library index or lineup scope
invalidates the cache. The server never caches complete HTTP responses or
shares viewer cursors. Matching lookups can join the same scan. A fifth
distinct concurrent scan returns HTTP 503. Browsers retry busy pages and
honor the server's rate-limit delay while their window remains valid.

For troubleshooting, run `docker compose logs --since 2h nostalgex-server`
and look for `Server Sync: too_many_attempts` (HTTP 429, group and seconds
until reset) or `Server Sync: guide_busy` (all four scans in use). Each
budget logs once per exhausted window. Concurrent reads log at most once
per minute. Neither warning includes request data. The browser retries a TV
approval once after an explicit ingress limit, provided the panel stays open.

The adapter rejects duplicate header fields, more than 64 fields or 8 KiB of
headers, request targets over 1,024 characters, query strings, absolute targets
and encoded/ambiguous paths. Protected paths use lowercase API v1 segments;
the eventual router must then select an exact supported route and method.
Only GET, HEAD, POST, PUT, PATCH and DELETE pass the method gate. Retain the
existing server connection/header/request timeouts and connection limits.

After ingress, exact route selection, authentication and applicable CSRF checks,
`readJsonBody` accepts only an uncompressed JSON object, at most 16 KiB, with a
five-second absolute read deadline. It checks declared and actual byte length,
chunked uploads, UTF-8 validity, aborts and trailers. It rejects arrays/scalars,
malformed JSON and alternate content types. Route-specific schemas and smaller
limits still apply. Never spread the parsed body into trusted domain options.
The nginx API ceiling is now 16 KiB to support explicit provider library selection,
matching this parser cap. Route schemas still reject unsupported bodies/fields.

`IngressError` carries only a fixed `status` and `code`. Send a credential-free
JSON error with `Cache-Control: no-store` and `Connection: close`; close rejected
uploads without draining/buffering them or leaving paused sockets alive. Do not
log raw request headers, targets or JSON. Node/nginx may reject malformed HTTP
earlier in their own error format. Browser/session integration, startup proxy
configuration are provided by the optional administration runtime.
The [administrator session adapter](SERVER-ADMIN-SESSIONS.md) now exercises these
checks for login/session/logout in isolated HTTP tests and in the explicitly
enabled runtime. The rest of the protected provider setup flow remains pending.

## Validation

`npm run test:server-ingress` checks private routed peers, public/unknown peers,
proxy spoofing/chains, TLS-context fixtures, Host/Origin, duplicates, attempt
budgets and actual local HTTP uploads/limits/timeouts. It makes no live provider
requests. TLS fixtures attest socket/proxy state; they are not a certificate test.

After building both local `:ci` images, `node
scripts/server-mode-docker-smoke.mjs` also replaces its disposable backend with
an ingress fixture. Real nginx must overwrite forged public-peer/HTTPS headers,
remove known alternatives, preserve Host for validation and reject hostile
Host/Origin and unsupported forwarding fields. The fixture endpoint exists only
in the test process. No physical Roku, routed network or real HTTPS deployment
has been verified by these tests.
