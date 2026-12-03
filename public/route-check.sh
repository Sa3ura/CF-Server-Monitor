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
SCHEDULE=""
UNSCHEDULE=0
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
  -schedule=FREQ     Also install a cron job: 6h | 12h | daily | weekly (time is derived from the server ID)
  -unschedule        Remove the cron job installed by -schedule and exit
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
    -schedule=*) SCHEDULE="${arg#*=}" ;;
    -unschedule) UNSCHEDULE=1 ;;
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

case "$SCHEDULE" in
  ""|6h|12h|daily|weekly) ;;
  *) echo "[!] Invalid -schedule value: $SCHEDULE (use 6h, 12h, daily or weekly)." >&2; exit 1 ;;
esac

if [ "$DRY_RUN" -eq 0 ] && [ "$UNSCHEDULE" -eq 0 ]; then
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

# ---------- 定时执行（cron） ----------
# -schedule=6h|12h|daily|weekly：按当前参数立即执行一次，同时把同样的命令写进 crontab；
# -unschedule：删除本脚本安装的定时任务后退出。
# 执行时刻由服务器 ID 派生出固定的分钟 / 小时，多台节点自然错开，不会同时请求外部服务。
# 定时命令（含 API_SECRET）写在仅属主可读的 runner 脚本里，而不是直接写进 crontab。

schedule_dir() {
  if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then
    echo "/etc/cfsm"
  else
    echo "${HOME:-/tmp}/.cfsm"
  fi
}

# schedule_cron_expr <6h|12h|daily|weekly> <小时偏移>
schedule_cron_expr() {
  local seed minute hour dow
  seed="$(printf '%s' "$SERVER_ID" | cksum | cut -d' ' -f1)"
  minute=$(( seed % 60 ))
  hour=$(( (seed / 60 + $2) % 24 ))
  dow=$(( (seed / 1440) % 7 ))
  case "$1" in
    6h) printf '%s %s,%s,%s,%s * * *' "$minute" $(( hour % 6 )) $(( hour % 6 + 6 )) $(( hour % 6 + 12 )) $(( hour % 6 + 18 )) ;;
    12h) printf '%s %s,%s * * *' "$minute" $(( hour % 12 )) $(( hour % 12 + 12 )) ;;
    daily) printf '%s %s * * *' "$minute" "$hour" ;;
    weekly) printf '%s %s * * %s' "$minute" "$hour" "$dow" ;;
    *) return 1 ;;
  esac
}

# remove_schedule <kind>
remove_schedule() {
  local marker="# cfsm-$1-check" current
  if command -v crontab >/dev/null 2>&1; then
    current="$(crontab -l 2>/dev/null || true)"
    if printf '%s\n' "$current" | grep -qF "$marker"; then
      { printf '%s\n' "$current" | grep -vF "$marker" || true; } | crontab -
    fi
  fi
  rm -f "$(schedule_dir)/$1-check.sh"
}

# install_schedule <kind> <频率> <小时偏移> <传给脚本的参数...>
install_schedule() {
  local kind="$1" freq="$2" offset="$3"
  shift 3
  local marker="# cfsm-${kind}-check" expr dir runner log current arg
  if ! command -v crontab >/dev/null 2>&1; then
    echo "[!] crontab not found; install cron (e.g. cronie / cron / busybox crond) to use -schedule." >&2
    return 1
  fi
  expr="$(schedule_cron_expr "$freq" "$offset")" || return 1
  dir="$(schedule_dir)"
  if ! mkdir -p "$dir" || ! chmod 700 "$dir"; then
    echo "[!] Cannot create ${dir}." >&2
    return 1
  fi
  runner="${dir}/${kind}-check.sh"
  log="${dir}/${kind}-check.log"
  {
    printf '#!/usr/bin/env bash\n'
    printf '# Installed by CF-Server-Monitor %s-check.sh (-schedule=%s). Remove: run the command with -unschedule.\n' "$kind" "$freq"
    printf 'curl -fsSL -A %q %q | bash -s --' "$USER_AGENT" "${PANEL_URL}/${kind}-check.sh"
    for arg in "$@"; do printf ' %q' "$arg"; done
    printf '\n'
  } > "$runner" || { echo "[!] Cannot write ${runner}." >&2; return 1; }
  chmod 700 "$runner" || return 1
  current="$(crontab -l 2>/dev/null || true)"
  {
    if [ -n "$current" ]; then
      printf '%s\n' "$current" | grep -vF "$marker" || true
    fi
    printf '%s bash %q > %q 2>&1 %s\n' "$expr" "$runner" "$log" "$marker"
  } | crontab - || { echo "[!] crontab update failed." >&2; return 1; }
  echo "[+] Scheduled ${kind} check (${freq}): cron '${expr}', runner ${runner}, log ${log}"
}

# handle_schedule <kind> <小时偏移> <原始参数...>：处理 -schedule / -unschedule，必要时直接退出
handle_schedule() {
  local kind="$1" offset="$2"
  shift 2
  local run_args=() arg
  for arg in "$@"; do
    case "$arg" in
      -schedule=*|-unschedule|-dry-run) ;;
      *) run_args+=("$arg") ;;
    esac
  done
  if [ "$UNSCHEDULE" -eq 1 ]; then
    remove_schedule "$kind"
    echo "[+] Removed scheduled ${kind} check."
    exit 0
  fi
  if [ -n "$SCHEDULE" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "[*] -dry-run: would schedule ${kind} check with cron '$(schedule_cron_expr "$SCHEDULE" "$offset")'"
    else
      install_schedule "$kind" "$SCHEDULE" "$offset" ${run_args[@]+"${run_args[@]}"} || echo "[!] Failed to install schedule; running once only." >&2
    fi
  fi
}

# 回程检测比解锁检测晚 3 小时，避免同一时刻两项检测叠加
handle_schedule route 3 "$@"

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
