# Authenticated provider selection and consent

Provider-mode runtime now exposes an independent consent and selection API.
The configured adapter is Plex first; the HTTP controller is provider-independent.
The [administrator page](SERVER-ADMIN-UI.md) now drives this API. Tests use fixture Plex replies, including one
complete flow through the actual local runtime and encrypted vault. No live Plex
account, Roku or synchronized guide has been tested or enabled.

Enable and locally provision [administration](SERVER-RUNTIME-ADMIN.md) and the
[provider vault runtime](SERVER-PROVIDER-RUNTIME.md) first. No first remote caller
bootstrap, default secret or automatic key/state initialization is introduced.
Every setup request requires validated browser ingress, the current session
cookie and `X-Nostalgex-CSRF`. New provider credentials come only from the
server-owned Plex PIN flow, never a TV token or caller-supplied account/grant.

The [browser page](SERVER-ADMIN-UI.md) uses Plex's documented forwarding flow:
it adds a fixed same-origin `/admin/#plex-return` callback to the official auth
URL, leaves in the same window and resumes through session/CSRF-protected POST.
Return markers are not authorization; the backend still polls the original PIN.
Original expiry, session ownership and explicit library confirmation remain.

## API sequence

All operations are POST under `/api/v1/admin/provider/setup/` and return uncached
JSON. Requests use exact paths with no query strings. Except start/resume, the body must
be a JSON object with exactly the listed fields.

| Operation | Body | Result |
|---|---|---|
| `start` | No body | 201 with opaque request ID, official Plex authorization URL, expiry and poll interval. Starts independent server consent. |
| `resume` | No body | 200 idle or pending request ID/original remaining lifetime for this exact session only. No PIN, token, selected metadata or URL. Read-only; never extends setup deadlines. |
| `poll` | `requestId` | Pending/proof-ready state. Respect the native five-second poll interval; an early poll returns 429. No provider token is returned. |
| `resources` | `requestId` | Authenticated connection choices: opaque `id`, server `name`, `origin` and `requiresLanHttp`. Makes no requests to those candidate media servers. |
| `libraries` | `requestId`, `connectionId`, boolean `allowLanHttp` | Video library choices with native `id`, display `name` and movie/show `type`. Rechecks the chosen connection before sending a resource token. |
| `complete` | `requestId`, array `libraryIds`, `confirm: true` | 200 `configured` and verification deadline after fresh identity/scope checks and synced encrypted persistence. No internal generation or provider secret is returned. |
| `cancel` | `requestId` | Cancels pending setup locally. Previously saved configuration is preserved. |

Poll/selection do not extend the original five-minute request/PIN proof deadline.
Logout, expiry, administrator rotation and shutdown invalidate pending authority.
Another browser session cannot adopt a request even if it belongs to the same
administrator. The session handle is rechecked after an awaited JSON upload, so
logout during upload cannot authorize a later mutation.

The official authorization URL contains an ephemeral PIN and is administrator-only.
Do not log it or put it in shared status/discovery. Selection metadata is also
administrator-only: it intentionally includes names and addresses needed for an
informed choice, while anonymous maintenance/status still exposes none of those.

## Choice and persistence boundaries

`createPlexIndexerSetup` now permits interactive selection after PIN consent;
existing trusted callers may still provide a fixed constructor selection. The new
`server/plex-selection.mjs` reuses the bounded JSON client and shared origin parser.

Resource lookup derives the current principal from Plex and snapshots only bounded
server/connection choices, not resource tokens. Each connection gets a fresh opaque
UUID. A new resource listing invalidates old choices and any previous selection.
The browser cannot supply a provider URL, machine identity, token or principal.

Before loading libraries, lookup repeats account/resource verification, requires
the same principal and registered connection, then checks unauthenticated PMS
identity at the selected origin. Only after identity matches is the resource
token sent for library enumeration. The account token stays at fixed Plex origins.
Private HTTP choices need explicit `allowLanHttp: true`; public HTTP choices,
credential-bearing URLs and non-origin URLs are excluded. No same-subnet rule,
certificate bypass or automatic fallback from HTTPS is added.

Only movie/show libraries are offered. Completion requires a nonempty, unique
subset of the listed IDs and explicit confirmation. It derives principal again
and reuses full current account/resource/identity/library verification before
saving. Invalid or changed selections are rejected rather than silently expanded.
No media items are scanned. Provider-controlled labels are untrusted display text;
the future UI must use text nodes rather than interpret them as HTML.

One setup request and one metadata/setup operation are active at a time. Existing
PIN capacity/rate limits apply. Resource enumeration is capped at 128 total
resources and 32 server resources. Up to 64 connection entries per server are
inspected; at most eight valid unique registered origins are advertised per
server. Extra interfaces, invalid addresses and duplicates do not reject the
entire server. Selection order follows the provider within these bounds. Video libraries
are capped at 128. Duplicate server/library identities are rejected, connection
origins deduplicated and malformed data denied. Provider responses retain the
five-second/512-KiB fetch limits. These are bounded initial contracts, not measured
library-performance claims.

nginx's API body ceiling is now 16 KiB, matching the bounded JSON reader so a list
of selected library IDs can fit. Existing header/connection/deadline limits remain;
status/maintenance/start/cancel schemas still constrain their own input. Native
proxy/parser rejection can be non-JSON; clients must check status before parsing.
Legacy shared-settings DAV behavior is unchanged.

Before/after vault checks retain current session/proof authority. An uncertain
write still disables the handle and may have changed disk; cancellation or a lost
reply must not claim rollback. Already committed consent survives logout and
cancel of a newer request. Successful setup notifies maintenance with the saved
generation/deadline. An older in-flight refresh cannot overwrite the new profile
or downgrade its status; subsequent refreshes use the newly saved scope.

## Status and remaining integration

Protected maintenance can now report verified after explicit setup, but public
status remains setup-required, ready false, pairing unavailable and no media
capabilities. A saved profile alone is not a canonical lineup, index or guide.
No write-back to Roku, local scan fallback or standalone setting migration occurs.

`npm run test:server-provider-setup` covers opaque choices, private HTTP opt-in,
token redaction/header separation, principal/origin/identity changes, malformed
metadata, ownership/logout races, explicit selection, encryption and the actual
runtime API. Existing setup/authorization/maintenance suites remain regressions.
Docker tests exercise invalid/unauthorized setup and the body ceiling without
contacting Plex. Both Docker images build.

Next bind future pairing/metadata to the current
verified provider scope. Refresh generations must be distinguished from changes
to account/library scope. Real Plex/Home/restricted-profile behavior, physical Roku,
TLS/routed networks and the complete browser-to-device approval checkpoint remain
unverified. Jellyfin/Emby Server Mode adapters are still future work.


## Web lineup draft validation

`POST /api/v1/admin/lineup/validate` accepts the web tuner's version-1 lineup draft
when administrator and provider modes are enabled. It uses the same origin,
administrator session and CSRF checks as provider setup. The request body is
limited to 16 KiB and the session must still be current after the upload.

The backend checks the provider kind, the exact channel catalog version, the
ordered server and library IDs, channel overrides and custom rules, package
membership, collection source references, and schedule policy. A valid response
contains `state: "validated"`, `catalogVersion`, and counts in `sources`,
`libraries`, and `channels`. Unknown fields or invalid selections return 400.
A schema or catalog version mismatch returns 409 with a fixed error code.

Validation only reads the draft and the packaged catalog.

### Temporary lineup staging

The same origin, administrator session, CSRF and 16 KiB body rules apply to
these POST routes under `/api/v1/admin/lineup/`.

| Route | JSON body | Result |
| --- | --- | --- |
| `stage` | `{ "expectedRevision": null, "draft": { ... } }` | 201 with `state: "staged"`, an opaque `draftId`, `expectedRevision`, `expiresAt` in Unix milliseconds, and the validation counts. Use the revision returned by `current` for an existing lineup. |
| `resume` | `{ "draftId": "..." }` | 200 with the original stage response, including its original deadline. |
| `cancel` | `{ "draftId": "..." }` | 200 with `state: "cancelled"`. |

Drafts live in memory for up to five minutes from the start of the upload,
with one draft per administrator session and a maximum of 32. A successful
replacement invalidates the previous handle. Resume and cancel require the
initiating session. A missing, expired, replaced or foreign handle returns
410 to an authenticated requester. Logout, administrator rotation and server
restart invalidate draft access.

### Plex consent for a staged lineup

In opt-in Plex Server Mode, these protected POST routes run independently of
the single-profile setup harness. The backend allows one active lineup consent
request per process. Its lifetime is limited by the staged draft, Plex PIN and
administrator session deadlines.

| Route under `/api/v1/admin/lineup/consent/` | JSON body | Result |
| --- | --- | --- |
| `start` | `{ "draftId": "...", "allowLanHttp": false }` | 201 with the backend-created request ID, Plex authorization URL, expiry and poll interval. |
| `resume` | No body | 200 with idle or the initiating session's request and draft IDs, state and remaining time. |
| `poll` | `{ "requestId": "..." }` | 200 with pending or proof-ready status after checking the original PIN with Plex. |
| `verify` | `{ "requestId": "...", "confirm": true }` | 200 with verified status, source count and remaining time. |
| `cancel` | `{ "requestId": "..." }` | 200 with cancelled status. |

Verification reads the account and registered servers with the backend-owned
Plex proof. It ranks up to eight registered origins per server using the tuner
resolver and checks the PMS identifier before sending the resource token to the
selected origin. Registered HTTPS routes use standard TLS checks. Private-IP
LAN HTTP requires explicit acknowledgment and is eligible for sources without
a supported registered HTTPS origin. The server checks every selected library
and holds the exact verified scope in memory until expiry or invalidation.
Verification has a 25-second budget with at most two sources processed at once.
The Settings consent flow and shared guides are pending.

### Canonical lineup publication

`POST /api/v1/admin/lineup/current` accepts an empty body and returns the
publication state, opaque `configRevision` and `scopeEpoch`, and whether provider
verification is required. A published lineup includes its current
`verificationState`. The initial revision and epoch are `null`.

`POST /api/v1/admin/lineup/publish` takes `{ "requestId": "...", "confirm": true }`
after successful verification. It rechecks the initiating session, draft,
provider proof and revision before writing. A concurrent publication invalidates
drafts based on the previous revision or consent epoch. The response contains
publication state and revision information.

One encrypted file holds the normalized configuration and the complete consent
bundle. The server stages and syncs the new file before replacing the previous
publication. Failed validation and invalidated consent leave the previous file
in place. An uncertain result after replacement requires reopen. The earlier
single-profile vault remains independent. A new configuration revision denotes a
configuration change, and explicit Plex re-consent issues a fresh scope epoch.

Publication pins the channel catalog version and submitted effective channel
rows. Missing stock rows inside enabled packages are recorded as exclusions
from that snapshot. Stock rows outside enabled packages remain package-filtered.
After a catalog version change, the protected status reports `catalog_mismatch`
so a fresh draft can be prepared.

### Revalidation and disabling consent

The server checks a saved lineup at startup and refreshes it without a browser
session. It resolves registered routes again, checks the same Plex account and
every selected source and library, and withholds verified scope while checking.
An unchanged refresh retains the revision and scope epoch. A temporary outage
keeps the saved consent and retries with backoff. A confirmed principal change,
denied credentials or missing previously authorized scope removes the saved
consent and changes the epoch. `current` then reports `authorization_required`.

`POST /api/v1/admin/lineup/revalidate` accepts an empty body and queues a check
subject to the existing retry cooldown. `POST /api/v1/admin/lineup/disable`
accepts `{ "configRevision": "...", "scopeEpoch": "...", "confirm": true }`.
Disabling preserves the configuration, retires the stored consent and changes
the epoch. A later publication requires fresh provider proof.

### Headless library index

After verifying a published lineup, the backend automatically reads the selected
Plex movie and TV libraries. It requests metadata in pages and writes a private,
credential-free index. The server joins episodes to their show metadata and uses
the Plex rating keys as internal item identifiers. A completed file is reused for
up to 24 hours before the server attempts a refresh. After restart the backend
must reverify the lineup before reading the saved index.

`POST /api/v1/admin/lineup/index-status` accepts an empty body and returns only
state and, when ready, item count and indexing time in Unix milliseconds. Scope
changes and disablement block access to the previous index. Within the current
verified scope, a failed scan keeps the last complete index. The backend limits
a scan to 100,000 playable items and 128 MiB of index data. The index covers
movie and episode metadata and the membership of selected Plex collections.
Collection listings are read only from selected libraries, and member keys
are resolved against the same verified server and library. Shared guides and
device pairing remain pending.

### Private schedule preview

The backend also prepares a private daily schedule from the completed, verified
index. It reuses the tuner's channel rules, catalog membership, collection and
franchise materialization, episode ordering and daily schedule engine.
An isolated worker runs in the lineup's configured timezone and retains adjacent
days for midnight carryover. A replacement index or lineup invalidates the
prior output.

`POST /api/v1/admin/lineup/schedule-status` accepts an empty body and returns
preparation state and, when prepared, channel count and limits. This preview
supports eligible stock and custom channels, selected Plex collections, and
franchises matched by the packaged dictionary. The server applies the same
channel time rules and watershed pool rules as the tuner, in the configured
lineup timezone. It schedules a complete programme only while that programme is
eligible, with a gap if nothing fits before a policy change. Programmes that
remain eligible can run over midnight. Enrichment-based franchise discovery is
pending. Schedule rows remain private.

## Operational failure diagnostics

Backend warnings contain fixed failure stages/reasons and numeric upstream status
only. They distinguish transport/format failures from resource, interface and
library validation limits. They do not include request URLs, headers, tokens,
response bodies, provider identities, names or media addresses. Public error codes
remain fixed. The setup API reports `provider_dns_unavailable` when the backend
cannot resolve a hostname and `provider_tls_hostname_mismatch` when the TLS
certificate does not match it. If a Plex LAN HTTPS hostname cannot be resolved,
the backend can use the private IPv4 address encoded in the hostname and still
verify the certificate against the original name. A failed native request does
not permit stale scope or bypass identity/library verification.
