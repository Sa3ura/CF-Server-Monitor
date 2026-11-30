#!/usr/bin/env bash
set -euo pipefail

SERVER_ID=""
SECRET=""
PANEL_URL=""
USER_AGENT="cfsm"
GH_PROXY=""
CT_TARGET="${CT_TARGET:-202.96.209.133}"
CU_TARGET="${CU_TARGET:-210.22.97.1}"
CM_TARGET="${CM_TARGET:-211.136.112.200}"
NEXTTRACE_BIN=""
NO_INSTALL=0
DRY_RUN=0
VERBOSE=0
TRACE_TIMEOUT="${TRACE_TIMEOUT:-35}"
TMP_DIR=""
TRACE_TOOL=""

cleanup() {
  if [ -n "${TMP_DIR}" ] && [ -d "${TMP_DIR}" ]; then
    rm -rf "${TMP_DIR}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://YOUR_PANEL/route-check.sh | bash -s -- -id=SERVER_ID -secret=API_SECRET -url=https://YOUR_PANEL [options]

Options:
  -id=ID             Server UUID
  -secret=SECRET     Panel API_SECRET
  -url=URL           Panel base URL (e.g. https://status.example.com)
  -ua=USER_AGENT     Custom User-Agent for API request (default: cfsm)
  -ghproxy=URL       GitHub mirror prefix when downloading nexttrace
  -ct=HOST_OR_IP     Custom China Telecom target (default: 202.96.209.133)
  -cu=HOST_OR_IP     Custom China Unicom target (default: 210.22.97.1)
  -cm=HOST_OR_IP     Custom China Mobile target (default: 211.136.112.200)
  -nexttrace=PATH    Use specified nexttrace binary
  -no-install        Do not temporarily download nexttrace; use system tools only
  -dry-run           Print detected JSON payload without posting to panel
  -v, --verbose      Print raw hops on stderr when a carrier stays unclassified
EOF
}

for arg in "$@"; do
  case "$arg" in
    -id=*) SERVER_ID="${arg#*=}" ;;
    -secret=*) SECRET="${arg#*=}" ;;
    -url=*) PANEL_URL="${arg#*=}" ;;
    -ua=*) USER_AGENT="${arg#*=}" ;;
    -ghproxy=*) GH_PROXY="${arg#*=}" ;;
    -ct=*) CT_TARGET="${arg#*=}" ;;
    -cu=*) CU_TARGET="${arg#*=}" ;;
    -cm=*) CM_TARGET="${arg#*=}" ;;
    -nexttrace=*) NEXTTRACE_BIN="${arg#*=}" ;;
    -no-install) NO_INSTALL=1 ;;
    -dry-run) DRY_RUN=1 ;;
    -v|--verbose) VERBOSE=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "[!] Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

PANEL_URL="${PANEL_URL%/}"

if [ "$DRY_RUN" -eq 0 ]; then
  if [ -z "$SERVER_ID" ] || [ -z "$SECRET" ] || [ -z "$PANEL_URL" ]; then
    echo "[!] -id, -secret, and -url are required." >&2
    usage >&2
    exit 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "[!] curl is required to report detected routes." >&2
    exit 1
  fi
fi

resolve_trace_tool() {
  if [ -n "$NEXTTRACE_BIN" ]; then
    if [ -x "$NEXTTRACE_BIN" ]; then
      TRACE_TOOL="nexttrace"
      return 0
    fi
    echo "[!] Specified nexttrace binary is not executable: $NEXTTRACE_BIN" >&2
    return 1
  fi

  if command -v nexttrace >/dev/null 2>&1; then
    NEXTTRACE_BIN="$(command -v nexttrace)"
    TRACE_TOOL="nexttrace"
    return 0
  fi

  if [ "$NO_INSTALL" -eq 0 ] && [ "$(uname -s 2>/dev/null || echo '')" = "Linux" ] && command -v curl >/dev/null 2>&1; then
    local raw_arch nt_arch=""
    raw_arch="$(uname -m 2>/dev/null || echo '')"
    case "$raw_arch" in
      x86_64|amd64) nt_arch="amd64" ;;
      aarch64|arm64) nt_arch="arm64" ;;
    esac
    if [ -n "$nt_arch" ]; then
      TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t cfsm-route)"
      local dl_bin="${TMP_DIR}/nexttrace"
      local dl_url="https://github.com/nxtrace/NTrace-core/releases/latest/download/nexttrace_linux_${nt_arch}"
      if [ -n "$GH_PROXY" ]; then
        dl_url="${GH_PROXY%/}/${dl_url}"
      fi
      echo "[*] Downloading temporary nexttrace (${nt_arch})..." >&2
      if curl -fsSL --connect-timeout 8 --max-time 15 -o "$dl_bin" "$dl_url" >/dev/null 2>&1; then
        chmod +x "$dl_bin"
        NEXTTRACE_BIN="$dl_bin"
        TRACE_TOOL="nexttrace"
        return 0
      fi
      echo "[!] Temporary nexttrace download failed, falling back to system traceroute tools." >&2
    fi
  fi

  if command -v traceroute >/dev/null 2>&1; then
    TRACE_TOOL="traceroute"
    return 0
  fi
  if command -v mtr >/dev/null 2>&1; then
    TRACE_TOOL="mtr"
    return 0
  fi
  if command -v tracepath >/dev/null 2>&1; then
    TRACE_TOOL="tracepath"
    return 0
  fi
  return 1
}

resolve_trace_tool || true
if [ -z "$TRACE_TOOL" ]; then
  echo "[!] No traceroute tool available (nexttrace / traceroute / mtr / tracepath)." >&2
  exit 1
fi

run_with_timeout() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "${TRACE_TIMEOUT}" "$@" </dev/null
  else
    "$@" </dev/null
  fi
}

run_trace() {
  local target="$1"
  local mode="${2:-icmp}"
  local out=""
  case "$TRACE_TOOL" in
    nexttrace)
      if [ "$mode" = "tcp" ]; then
        out="$(run_with_timeout "$NEXTTRACE_BIN" -T -n -m 25 -q 1 -g en "$target" 2>/dev/null || true)"
      else
        out="$(run_with_timeout "$NEXTTRACE_BIN" -n -m 25 -q 1 -g en "$target" 2>/dev/null || true)"
      fi
      ;;
    traceroute)
      out="$(run_with_timeout traceroute -n -q 1 -w 2 -m 25 "$target" 2>/dev/null || true)"
      ;;
    mtr)
      out="$(run_with_timeout mtr -n -r -c 1 "$target" 2>/dev/null || true)"
      ;;
    tracepath)
      out="$(run_with_timeout tracepath -n -m 25 "$target" 2>/dev/null || true)"
      ;;
  esac
  printf '%s' "$out"
}

classify_route() {
  local carrier="$1"
  local hops="$2"
  case "$carrier" in
    ct)
      local has_5943=0 has_20297=0 has_ctg=0
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4809([^A-Za-z0-9]|$)|59\.43\.|CN2-BackBone'; then has_5943=1; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4134([^A-Za-z0-9]|$)|202\.97\.'; then has_20297=1; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS23764([^A-Za-z0-9]|$)|CTGNet'; then has_ctg=1; fi
      if [ "$has_5943" -eq 1 ] && [ "$has_20297" -eq 1 ]; then printf 'CN2 GT'; return 0; fi
      if [ "$has_5943" -eq 1 ]; then printf 'CN2 GIA'; return 0; fi
      if [ "$has_ctg" -eq 1 ]; then printf 'CTGNet'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS9929([^A-Za-z0-9]|$)|218\.105\.|210\.51\.'; then printf '9929'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58807([^A-Za-z0-9]|$)|221\.183\.(55|120)\.|58\.86\.'; then printf 'CMIN2'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4837([^A-Za-z0-9]|$)|219\.158\.'; then printf '4837'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58453([^A-Za-z0-9]|$)|223\.120\.|223\.118\.|223\.119\.'; then printf 'CMI'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS10099([^A-Za-z0-9]|$)|CUG-BACKBONE'; then printf 'CUG'; return 0; fi
      if [ "$has_20297" -eq 1 ]; then printf '163'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4812([^A-Za-z0-9]|$)|CHINANET'; then printf '163'; return 0; fi
      ;;
    cu)
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS9929([^A-Za-z0-9]|$)|218\.105\.|210\.51\.'; then printf '9929'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4809([^A-Za-z0-9]|$)|59\.43\.|CN2-BackBone'; then printf 'CN2 GIA'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58807([^A-Za-z0-9]|$)|221\.183\.(55|120)\.|58\.86\.'; then printf 'CMIN2'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4837([^A-Za-z0-9]|$)|219\.158\.'; then printf '4837'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58453([^A-Za-z0-9]|$)|223\.120\.|223\.118\.|223\.119\.'; then printf 'CMI'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS10099([^A-Za-z0-9]|$)|CUG-BACKBONE'; then printf 'CUG'; return 0; fi
      ;;
    cm)
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58807([^A-Za-z0-9]|$)|221\.183\.(55|120)\.|58\.86\.'; then printf 'CMIN2'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4809([^A-Za-z0-9]|$)|59\.43\.|CN2-BackBone'; then printf 'CN2 GIA'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS9929([^A-Za-z0-9]|$)|218\.105\.|210\.51\.'; then printf '9929'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS58453([^A-Za-z0-9]|$)|223\.120\.|223\.118\.|223\.119\.'; then printf 'CMI'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS4837([^A-Za-z0-9]|$)|219\.158\.'; then printf '4837'; return 0; fi
      if printf '%s' "$hops" | grep -Eiq '(^|[^A-Za-z0-9])AS9808([^A-Za-z0-9]|$)|221\.176\.|221\.183\.'; then printf 'CMI'; return 0; fi
      ;;
  esac
  printf ''
}

probe_carrier() {
  local carrier="$1"
  local target="$2"
  local hops="" route="" hops_tcp=""
  hops="$(run_trace "$target" icmp)"
  route="$(classify_route "$carrier" "$hops")"
  if [ -z "$route" ] && [ "$TRACE_TOOL" = "nexttrace" ]; then
    hops_tcp="$(run_trace "$target" tcp)"
    if [ -n "$hops_tcp" ]; then
      hops="$hops_tcp"
      route="$(classify_route "$carrier" "$hops_tcp")"
    fi
  fi
  if [ -z "$route" ] && [ "$VERBOSE" -eq 1 ]; then
    echo "--- [${carrier}] raw hops ---" >&2
    printf '%s\n' "$hops" >&2
    echo "---------------------------" >&2
  fi
  printf '%s' "$route"
}

json_escape() {
  printf '%s' "$1" | tr -d '\r\n' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

echo "[*] Probing three-network return routes via ${TRACE_TOOL}..."
ROUTE_CT="$(probe_carrier ct "$CT_TARGET")"
echo "  CT (${CT_TARGET}): ${ROUTE_CT:-unclassified}"

ROUTE_CU="$(probe_carrier cu "$CU_TARGET")"
echo "  CU (${CU_TARGET}): ${ROUTE_CU:-unclassified}"

ROUTE_CM="$(probe_carrier cm "$CM_TARGET")"
echo "  CM (${CM_TARGET}): ${ROUTE_CM:-unclassified}"

FIELDS=()
if [ -n "$ROUTE_CT" ]; then FIELDS+=("\"route_ct\":\"$(json_escape "$ROUTE_CT")\""); fi
if [ -n "$ROUTE_CU" ]; then FIELDS+=("\"route_cu\":\"$(json_escape "$ROUTE_CU")\""); fi
if [ -n "$ROUTE_CM" ]; then FIELDS+=("\"route_cm\":\"$(json_escape "$ROUTE_CM")\""); fi

if [ "${#FIELDS[@]}" -eq 0 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '{"id":"%s","secret":"%s"}\n' "$(json_escape "$SERVER_ID")" "$(json_escape "$SECRET")"
    exit 0
  fi
  echo "[!] Could not classify any three-net route from traceroute output; skipping report." >&2
  exit 0
fi

JOINED_FIELDS=""
for field in "${FIELDS[@]}"; do
  if [ -n "$JOINED_FIELDS" ]; then
    JOINED_FIELDS="${JOINED_FIELDS},${field}"
  else
    JOINED_FIELDS="${field}"
  fi
done

PAYLOAD="{\"id\":\"$(json_escape "$SERVER_ID")\",\"secret\":\"$(json_escape "$SECRET")\",${JOINED_FIELDS}}"

if [ "$DRY_RUN" -eq 1 ]; then
  printf '%s\n' "$PAYLOAD"
  exit 0
fi

CURL_UA_ARGS=()
if [ -n "$USER_AGENT" ]; then
  CURL_UA_ARGS=(-A "$USER_AGENT")
fi

RESP="$(curl -fsSL "${CURL_UA_ARGS[@]}" -X POST "${PANEL_URL}/api/route" -H "Content-Type: application/json" -d "$PAYLOAD")"
echo "[+] Reported three-net routes: ${RESP}"
