#!/bin/sh
# Writes the tuner's runtime config from the environment. nginx serves it at
# /config.json (see docker/nginx.conf). Runs from the nginx image's entrypoint,
# as the unprivileged nginx user, before nginx starts.
#
#   NOSTALGEX_ENRICHMENT=on   (default) TMDB/OMDb metadata from the shared cache and
#                             the nostalgex.app relay. Only TMDB and IMDb ids are sent.
#   NOSTALGEX_ENRICHMENT=off  no Supabase or relay requests at all.
#
#   NOSTALGEX_SHARED_SETTINGS=on   (default) the container holds one lineup (which packages
#                             are on, the channel settings, collections, franchises) in the
#                             /data volume, and every browser starts from it. Needs /data to be
#                             writable (mount a volume on it); without that each browser keeps
#                             its own, as before. Never holds a sign-in. off: no shared file.
#
# tunerVersion is what Settings shows as WEB TUNER 1.0.3 · DOCKER. It comes from
# NOSTALGEX_TUNER_VERSION, which the image sets from its build arg (the release tag's
# version), else from the config.json the build wrote next to the pages (package.json
# "tunerVersion"). Neither: an empty string, and Settings shows no version line.
set -eu

raw="${NOSTALGEX_ENRICHMENT:-on}"
case "$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')" in
  on|true|1|yes) enrichment=true ;;
  off|false|0|no) enrichment=false ;;
  *)
    # A typo should not quietly send requests someone tried to turn off.
    echo "$0: NOSTALGEX_ENRICHMENT must be on or off, got '$raw'. Treating it as off." >&2
    enrichment=false
    ;;
esac

safe_version() {
  case "$1" in
    ''|*[!A-Za-z0-9._-]*) return 1 ;;
  esac
}

version="${NOSTALGEX_TUNER_VERSION:-}"
if ! safe_version "$version"; then
  version="$(sed -n 's/.*"tunerVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    /usr/share/nginx/html/config.json 2>/dev/null | head -n 1)"
  safe_version "$version" || version=
fi

mkdir -p /tmp/nostalgex
printf '{"tunerVersion":"%s","musicLookups":false,"enrichment":%s}\n' "$version" "$enrichment" \
  > /tmp/nostalgex/config.json

rm -f /tmp/nostalgex/roku-test-tls.conf
if [ "${NOSTALGEX_ROKU_TEST_TLS:-off}" = on ]; then
    cat > /tmp/nostalgex/roku-test-tls.conf <<'TLS'
listen 8443 ssl;
ssl_certificate /run/nostalgex-roku-test/server.pem;
ssl_certificate_key /run/nostalgex-roku-test/server.key;
ssl_protocols TLSv1.2 TLSv1.3;
TLS
fi

# Optional backend routing. The ordinary image remains static unless explicitly on.
# Root Compose uses a Unix socket. Older overlays use the internal service name.
rm -f /tmp/nostalgex/server.conf /tmp/nostalgex/server-proxy.inc /tmp/nostalgex/web-loopback.conf
mkdir -p /tmp/nostalgex-http
rm -f /tmp/nostalgex-http/forwarding.conf
case "${NOSTALGEX_SERVER_MODE:-off}" in
  off) ;;
  on)
    if [ "${NOSTALGEX_WEB_LOOPBACK:-off}" = on ]; then
      printf 'listen 8081;\n' > /tmp/nostalgex/web-loopback.conf
    fi
    tls_proxy="${NOSTALGEX_TLS_PROXY_IP:-}"
    if [ -n "$tls_proxy" ] && ! printf '%s\n' "$tls_proxy" | awk -F. '
      NR != 1 || NF != 4 { invalid = 1 }
      { for (i = 1; i <= NF; i++) if ($i !~ /^(0|[1-9][0-9]?[0-9]?)$/ || $i > 255) invalid = 1 }
      END { exit (NR != 1 || invalid) }'; then
      echo "$0: NOSTALGEX_TLS_PROXY_IP must be a single IPv4 address." >&2
      exit 1
    fi
    {
      printf 'geo $nostalgex_tls_proxy { default 0;\n'
      if [ -n "$tls_proxy" ]; then printf '    %s 1;\n' "$tls_proxy"; fi
      cat <<'FORWARDING'
}
map "$nostalgex_tls_proxy:$http_x_forwarded_proto" $nostalgex_client_scheme {
    default $scheme;
    "1:https" https;
}
map "$nostalgex_tls_proxy:$http_x_forwarded_proto" $nostalgex_forwarded_address {
    default $remote_addr;
    "1:https" $http_x_forwarded_for;
}
map $server_port $nostalgex_client_address {
    default $nostalgex_forwarded_address;
    8081 127.0.0.1;
}
FORWARDING
    } > /tmp/nostalgex-http/forwarding.conf
    case "${NOSTALGEX_PROXY_SOCKET:-off}" in
      on)
        printf '    proxy_pass http://unix:/run/nostalgex-proxy/api.sock;\n' > /tmp/nostalgex/server-proxy.inc
        ;;
      off)
        cat > /tmp/nostalgex/server-proxy.inc <<'TCP'
    resolver 127.0.0.11 valid=10s ipv6=off;
    resolver_timeout 1s;
    set $nostalgex_api http://nostalgex-server:8090;
    proxy_pass $nostalgex_api;
TCP
        ;;
      *)
        echo "$0: NOSTALGEX_PROXY_SOCKET must be on or off." >&2
        exit 1
        ;;
    esac
    cat >> /tmp/nostalgex/server-proxy.inc <<'PROXY'
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    # The backend receives exactly one peer and TLS state, attested by nginx.
    # Host stays client-supplied for the backend's explicit origin allowlist.
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $nostalgex_client_address;
    proxy_set_header X-Forwarded-Proto $nostalgex_client_scheme;
    proxy_set_header Forwarded "";
    proxy_set_header X-Forwarded-Host "";
    proxy_set_header X-Forwarded-Port "";
    proxy_set_header X-Forwarded-Server "";
    proxy_set_header X-Real-IP "";
    proxy_connect_timeout 2s;
    proxy_send_timeout 5s;
    client_max_body_size 16k;
    # Preserve typed upstream errors; local connection/timeouts still use error_page.
    proxy_intercept_errors off;
    error_page 502 504 =503 @nostalgex_api_unavailable;
PROXY
    cat > /tmp/nostalgex/server.conf <<'CONF'
location ^~ /api/ {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 5s;
}
location ^~ /api/v1/admin/provider/setup/ {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 35s;
}
location ^~ /api/v1/admin/lineup/consent/ {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 35s;
}
location = /api/v1/device/renew {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 30s;
}
location = /api/v1/pairing/proof {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 30s;
}
location = /api/v1/pairing/proof-authorization {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 30s;
}
location = /api/v1/device/renew-authorization {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 30s;
}
location = /api/v1/roku/http-exchange {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    # The sealed transport also carries Plex proof and device renewal.
    proxy_read_timeout 30s;
}
location = /admin { return 308 /admin/; }
location ^~ /admin/ {
    access_log off;
    error_log /dev/null;
    include /tmp/nostalgex/server-proxy.inc;
    proxy_read_timeout 5s;
}
location @nostalgex_api_unavailable {
    default_type application/json;
    add_header Cache-Control "no-store" always;
    add_header X-Content-Type-Options "nosniff" always;
    return 503 '{"error":{"code":"server_unavailable"}}';
}
CONF
    ;;
  *)
    echo "$0: NOSTALGEX_SERVER_MODE must be on or off." >&2
    exit 1
    ;;
esac

# The shared lineup: one location for one file, written only when it can work. A nginx
# without the WebDAV module (the PUT) would refuse to start on the directive, so it is
# checked here and the location is simply left out.
rm -f /tmp/nostalgex/settings.conf
shared_raw="${NOSTALGEX_SHARED_SETTINGS:-on}"
case "$(printf '%s' "$shared_raw" | tr '[:upper:]' '[:lower:]')" in
  on|true|1|yes) shared=on ;;
  off|false|0|no) shared=off ;;
  *)
    echo "$0: NOSTALGEX_SHARED_SETTINGS must be on or off, got '$shared_raw'. Treating it as off." >&2
    shared=off
    ;;
esac
if [ "$shared" = on ]; then
  if nginx -V 2>&1 | grep -q -- '--with-http_dav_module'; then
    cat > /tmp/nostalgex/settings.conf <<'CONF'
location = /nostalgex-settings.json {
    root /data;
    default_type application/json;
    expires -1;
    add_header X-Nostalgex-Settings "on" always;
    add_header X-Content-Type-Options "nosniff" always;
    dav_methods PUT;
    create_full_put_path off;
    client_max_body_size 256k;
    limit_except GET HEAD PUT { deny all; }
}
CONF
    echo "$0: shared lineup on (/data/nostalgex-settings.json; mount a writable volume on /data to keep it)"
  else
    echo "$0: this nginx has no WebDAV module, so the shared lineup is off; each browser keeps its own" >&2
  fi
fi

label="${version:-(no version)}"
if [ "$enrichment" = true ]; then
  echo "$0: Nostalgex tuner $label, metadata enrichment on (NOSTALGEX_ENRICHMENT=off turns it off)"
else
  echo "$0: Nostalgex tuner $label, metadata enrichment off"
fi
