# Sourced by the canary's check steps (.github/workflows/canary.yml): sends their requests to
# passport.gov.ph through the residential proxy in CANARY_PROXY_URL, because Cloudflare's bot check stops
# GitHub's runners. The URL carries credentials: it is masked and never printed.
#
# A {session} in it, as in the server's UPSTREAM_PROXY_URL, picks the exit. Cloudflare challenges some exits
# (on the session page only about one exit in four passes; the server keeps one that did for an hour), so this
# makes ten, spread over 1-1,000,000 as the server's random picks are, derived from the run id so they are
# the same in every step: HTTPS_PROXY is the first,
# CANARY_PROXY_URLS lists all ten (space-separated) for the scripts to move to the next when challenged.
# Each is masked whole and by its user name and password.
# Unset or empty: the checks go direct.
if [ -n "${CANARY_PROXY_URL:-}" ]; then
  seed=${GITHUB_RUN_ID:-$$}
  CANARY_PROXY_URLS=""
  for i in 0 1 2 3 4 5 6 7 8 9; do
    url="${CANARY_PROXY_URL//\{session\}/$(((seed * 7919 + i * 104729) % 1000000 + 1))}"
    echo "::add-mask::$url"
    creds="${url#*://}"
    case "$creds" in
      *@*)
        creds="${creds%@*}"
        echo "::add-mask::${creds%%:*}"
        case "$creds" in *:*) echo "::add-mask::${creds#*:}" ;; esac
        ;;
    esac
    CANARY_PROXY_URLS="${CANARY_PROXY_URLS:+$CANARY_PROXY_URLS }$url"
  done
  HTTPS_PROXY="${CANARY_PROXY_URLS%% *}"
  unset seed url creds i CANARY_PROXY_URL
  export HTTPS_PROXY CANARY_PROXY_URLS
  # Node's fetch reads HTTPS_PROXY only with this; Python's urllib and ui.mjs read it as is.
  export NODE_USE_ENV_PROXY=1
fi
