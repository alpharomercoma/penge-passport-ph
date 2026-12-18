# Sourced by the canary's check steps (.github/workflows/canary.yml): sends their requests to
# passport.gov.ph through the residential proxy in CANARY_PROXY_URL, because Cloudflare's bot check stops
# GitHub's runners. The URL carries credentials: it is masked and never printed. A {session} in it, as in
# the server's UPSTREAM_PROXY_URL, becomes a number fixed for the run, so every step leaves by the same exit.
# Unset or empty: the checks go direct.
if [ -n "${CANARY_PROXY_URL:-}" ]; then
  HTTPS_PROXY="${CANARY_PROXY_URL//\{session\}/$((${GITHUB_RUN_ID:-$$} % 100000))}"
  echo "::add-mask::$HTTPS_PROXY"
  # The credentials on their own too, in case a client's error quotes them apart from the URL.
  creds="${HTTPS_PROXY#*://}"
  case "$creds" in
    *@*)
      creds="${creds%@*}"
      echo "::add-mask::${creds%%:*}"
      case "$creds" in *:*) echo "::add-mask::${creds#*:}" ;; esac
      ;;
  esac
  unset creds
  export HTTPS_PROXY
  # Node's fetch reads HTTPS_PROXY only with this; Python's urllib and ui.mjs read it as is.
  export NODE_USE_ENV_PROXY=1
  unset CANARY_PROXY_URL
fi
