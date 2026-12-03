#!/usr/bin/env bash
# CF-Server-Monitor 流媒体 / AI 解锁检测
# 在节点上直接请求各服务，用节点自己的出口 IP 判断解锁情况，结果上报到面板 /api/unlock。
# 检测思路参考社区的 RegionRestrictionCheck 等脚本，代码为本项目独立实现。
set -uo pipefail

SERVER_ID=""
SECRET=""
PANEL_URL=""
USER_AGENT="cfsm"
IP_MODE="auto"
DRY_RUN=0
SCHEDULE=""
UNSCHEDULE=0
TIMEOUT="${UNLOCK_TIMEOUT:-10}"
UA_BROWSER="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
DISNEY_API_KEY="ZGlzbmV5JmJyb3dzZXImMS4wLjA.Cu56AgSfBTDag5NiRA81oLHkDZfu5L3CKadnefEAY84"
TMP_DIR=""

cleanup() {
  if [ -n "${TMP_DIR}" ] && [ -d "${TMP_DIR}" ]; then
    rm -rf "${TMP_DIR}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://YOUR_PANEL/unlock-check.sh | bash -s -- -id=SERVER_ID -secret=API_SECRET -url=https://YOUR_PANEL [options]

Options:
  -id=ID          Server UUID
  -secret=SECRET  Panel API_SECRET
  -url=URL        Panel base URL (e.g. https://status.example.com)
  -ua=USER_AGENT  Custom User-Agent for the panel API request (default: cfsm)
  -4              Test IPv4 only
  -6              Test IPv6 only
  -dry-run        Print the JSON payload without posting to the panel
  -schedule=FREQ  Also install a cron job: 6h | 12h | daily | weekly (time is derived from the server ID)
  -unschedule     Remove the cron job installed by -schedule and exit

Services: Netflix, Disney+, YouTube Premium, ChatGPT, Claude, Gemini, TikTok
EOF
}

for arg in "$@"; do
  case "$arg" in
    -id=*) SERVER_ID="${arg#*=}" ;;
    -secret=*) SECRET="${arg#*=}" ;;
    -url=*) PANEL_URL="${arg#*=}" ;;
    -ua=*) USER_AGENT="${arg#*=}" ;;
    -4) IP_MODE="4" ;;
    -6) IP_MODE="6" ;;
    -dry-run) DRY_RUN=1 ;;
    -schedule=*) SCHEDULE="${arg#*=}" ;;
    -unschedule) UNSCHEDULE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[!] Unknown option: $arg" >&2; usage; exit 1 ;;
  esac
done

if ! command -v curl >/dev/null 2>&1; then
  echo "[!] curl is required." >&2
  exit 1
fi

case "$SCHEDULE" in
  ""|6h|12h|daily|weekly) ;;
  *) echo "[!] Invalid -schedule value: $SCHEDULE (use 6h, 12h, daily or weekly)." >&2; exit 1 ;;
esac

if [ "$DRY_RUN" -eq 0 ] && [ "$UNSCHEDULE" -eq 0 ]; then
  if [ -z "$SERVER_ID" ] || [ -z "$SECRET" ] || [ -z "$PANEL_URL" ]; then
    echo "[!] -id, -secret and -url are required (or use -dry-run)." >&2
    usage
    exit 1
  fi
fi

PANEL_URL="${PANEL_URL%/}"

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

# 解锁检测排在每天固定时刻（偏移 0 小时），回程检测偏移 3 小时，避免同时跑
handle_schedule unlock 0 "$@"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t cfsm-unlock)"

# ---------- helpers ----------

# fetch <ipver> <outfile> <curl args...>
# 正文写入 outfile，stdout 输出 "http_code effective_url"；网络失败时 http_code 为 000
fetch() {
  local ipver="$1" out="$2"
  shift 2
  curl "-${ipver}" -sL --max-time "$TIMEOUT" -A "$UA_BROWSER" -o "$out" -w '%{http_code} %{url_effective}' "$@" 2>/dev/null || true
}

upper() {
  printf '%s' "$1" | tr '[:lower:]' '[:upper:]'
}

# 地区码只保留 2-3 位字母
clean_region() {
  local value
  value="$(upper "$1")"
  case "$value" in
    [A-Z][A-Z]|[A-Z][A-Z][A-Z]) printf '%s' "$value" ;;
    *) printf '' ;;
  esac
}

# 每个检测函数输出 "status region"，status ∈ yes|no|originals|web|soon|failed

check_netflix() {
  local v="$1" r1 r2 code1 code2 region
  r1="$(fetch "$v" "$TMP_DIR/nf1" -H 'Accept-Language: en-US,en;q=0.9' 'https://www.netflix.com/title/81280792')"
  r2="$(fetch "$v" "$TMP_DIR/nf2" -H 'Accept-Language: en-US,en;q=0.9' 'https://www.netflix.com/title/70143836')"
  code1="${r1%% *}"
  code2="${r2%% *}"
  if [ "$code1" = "000" ] && [ "$code2" = "000" ]; then echo "failed"; return; fi
  if [ "$code1" = "403" ] && [ "$code2" = "403" ]; then echo "no"; return; fi
  region="$(grep -o '"requestCountry":{[^}]*}' "$TMP_DIR/nf1" "$TMP_DIR/nf2" 2>/dev/null | grep -o '"id":"[A-Za-z]*"' | head -n1 | cut -d'"' -f4)"
  region="$(clean_region "$region")"
  local miss1=0 miss2=0
  if [ "$code1" != "200" ] || grep -q 'Oh no!' "$TMP_DIR/nf1" 2>/dev/null; then miss1=1; fi
  if [ "$code2" != "200" ] || grep -q 'Oh no!' "$TMP_DIR/nf2" 2>/dev/null; then miss2=1; fi
  if [ "$miss1" -eq 0 ] || [ "$miss2" -eq 0 ]; then
    echo "yes $region"
  elif [ -n "$region" ]; then
    echo "originals $region"
  else
    echo "failed"
  fi
}

check_disney() {
  local v="$1" devices assertion token refresh graph final region supported
  if [ "$v" = "6" ]; then echo "failed"; return; fi
  devices="$(curl -4 -s --max-time "$TIMEOUT" -A "$UA_BROWSER" -X POST 'https://disney.api.edge.bamgrid.com/devices' \
    -H "authorization: Bearer ${DISNEY_API_KEY}" -H 'content-type: application/json; charset=UTF-8' \
    -d '{"deviceFamily":"browser","applicationRuntime":"chrome","deviceProfile":"windows","attributes":{}}' 2>/dev/null || true)"
  if [ -z "$devices" ]; then echo "failed"; return; fi
  if printf '%s' "$devices" | grep -qi '403 ERROR'; then echo "no"; return; fi
  assertion="$(printf '%s' "$devices" | sed -n 's/.*"assertion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if [ -z "$assertion" ]; then echo "failed"; return; fi

  token="$(curl -4 -s --max-time "$TIMEOUT" -A "$UA_BROWSER" -X POST 'https://disney.api.edge.bamgrid.com/token' \
    -H "authorization: Bearer ${DISNEY_API_KEY}" \
    --data "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&latitude=0&longitude=0&platform=browser&subject_token=${assertion}&subject_token_type=urn%3Abamtech%3Aparams%3Aoauth%3Atoken-type%3Adevice" 2>/dev/null || true)"
  if [ -z "$token" ]; then echo "failed"; return; fi
  if printf '%s' "$token" | grep -qi 'forbidden-location\|403 ERROR'; then echo "no"; return; fi
  refresh="$(printf '%s' "$token" | sed -n 's/.*"refresh_token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  if [ -z "$refresh" ]; then echo "failed"; return; fi

  graph="$(curl -4 -s --max-time "$TIMEOUT" -A "$UA_BROWSER" -X POST 'https://disney.api.edge.bamgrid.com/graph/v1/device/graphql' \
    -H "authorization: ${DISNEY_API_KEY}" -H 'content-type: application/json' \
    -d "{\"query\":\"mutation refreshToken(\$input: RefreshTokenInput!) { refreshToken(refreshToken: \$input) { activeSession { sessionId } } }\",\"variables\":{\"input\":{\"refreshToken\":\"${refresh}\"}}}" 2>/dev/null || true)"
  region="$(clean_region "$(printf '%s' "$graph" | grep -o '"countryCode":"[A-Za-z]*"' | head -n1 | cut -d'"' -f4)")"
  supported="$(printf '%s' "$graph" | grep -o '"inSupportedLocation":[a-z]*' | head -n1 | cut -d: -f2)"
  final="$(curl -4 -sL --max-time "$TIMEOUT" -A "$UA_BROWSER" -o /dev/null -w '%{url_effective}' 'https://www.disneyplus.com' 2>/dev/null || true)"

  if [ -z "$region" ]; then echo "no"; return; fi
  if [ "$region" = "JP" ]; then echo "yes JP"; return; fi
  if printf '%s' "$final" | grep -q 'preview\|unavailable'; then echo "no $region"; return; fi
  case "$supported" in
    true) echo "yes $region" ;;
    false) echo "soon $region" ;;
    *) echo "failed $region" ;;
  esac
}

check_youtube() {
  local v="$1" res code region
  res="$(fetch "$v" "$TMP_DIR/yt" -H 'Accept-Language: en' -b 'CONSENT=YES+cb.20220301-11-p0.en+FX+700' 'https://www.youtube.com/premium')"
  code="${res%% *}"
  if [ "$code" = "000" ]; then echo "failed"; return; fi
  if grep -q 'www.google.cn' "$TMP_DIR/yt" 2>/dev/null; then echo "no CN"; return; fi
  region="$(clean_region "$(grep -o '"countryCode":"[A-Za-z]*"' "$TMP_DIR/yt" 2>/dev/null | head -n1 | cut -d'"' -f4)")"
  if grep -q 'Premium is not available in your country' "$TMP_DIR/yt" 2>/dev/null; then echo "no $region"; return; fi
  if grep -q 'purchaseButtonOverride\|Start trial' "$TMP_DIR/yt" 2>/dev/null || [ -n "$region" ]; then
    echo "yes $region"
  else
    echo "failed"
  fi
}

check_chatgpt() {
  local v="$1" compliance ios region
  # 地区是否受支持：不支持的地区会返回 unsupported_country
  compliance="$(curl "-${v}" -s --max-time "$TIMEOUT" -A "$UA_BROWSER" 'https://api.openai.com/compliance/cookie_requirements' \
    -H 'authorization: Bearer null' -H 'origin: https://platform.openai.com' -H 'referer: https://platform.openai.com/' 2>/dev/null || true)"
  # App 端是否放行：iOS 接口提示 VPN 或 cf_details 带 (1)/(2)（不允许的 ISP）时只能用网页版。
  # 注意：机房 IP 用非 App 客户端访问时普遍返回 "Request is not allowed" + type:dc，
  # 这并不代表 App 被拦，不能据此判为仅网页（社区脚本同样不把它当成拦截）。
  ios="$(curl "-${v}" -sL --max-time "$TIMEOUT" -A "$UA_BROWSER" 'https://ios.chat.openai.com/' 2>/dev/null || true)"
  if [ -z "$compliance" ] && [ -z "$ios" ]; then echo "failed"; return; fi
  region="$(clean_region "$(curl "-${v}" -s --max-time "$TIMEOUT" 'https://chatgpt.com/cdn-cgi/trace' 2>/dev/null | sed -n 's/^loc=//p')")"
  if printf '%s' "$compliance" | grep -q 'unsupported_country'; then echo "no $region"; return; fi
  if printf '%s' "$ios" | grep -q 'blocked_why_headline\|unsupported_country_region_territory'; then echo "no $region"; return; fi
  if [ -z "$compliance" ]; then echo "failed $region"; return; fi
  if printf '%s' "$ios" | grep -qi 'VPN' || printf '%s' "$ios" | grep -q '"cf_details"[^}]*([12])'; then
    echo "web $region"
  else
    echo "yes $region"
  fi
}

check_claude() {
  local v="$1" res code url
  res="$(fetch "$v" /dev/null 'https://claude.ai/')"
  code="${res%% *}"
  url="${res#* }"
  if [ "$code" = "000" ]; then echo "failed"; return; fi
  case "$url" in
    *unavailable*) echo "no" ;;
    *) echo "yes" ;;
  esac
}

check_gemini() {
  local v="$1" res code region
  res="$(fetch "$v" "$TMP_DIR/gm" -c "$TMP_DIR/gm.cookie" -b "$TMP_DIR/gm.cookie" 'https://gemini.google.com')"
  code="${res%% *}"
  if [ "$code" = "000" ] || printf '%s' "$res" | grep -q '/sorry/'; then echo "failed"; return; fi
  region="$(clean_region "$(grep -o ',2,1,200,"[A-Z]\{3\}"' "$TMP_DIR/gm" 2>/dev/null | head -n1 | sed 's/.*"\([A-Z]*\)"/\1/')")"
  # 可用性标记 45631641 的格式随前端版本变化，两种写法都兼容
  if grep -q '45631641,null,true\|45631641\\":true' "$TMP_DIR/gm" 2>/dev/null; then
    echo "yes $region"
  elif grep -q '45631641,null,false\|45631641\\":false' "$TMP_DIR/gm" 2>/dev/null; then
    echo "no $region"
  else
    echo "failed $region"
  fi
}

check_tiktok() {
  local v="$1" res code url region
  res="$(fetch "$v" /dev/null 'https://www.tiktok.com/')"
  code="${res%% *}"
  url="${res#* }"
  if [ "$code" = "000" ]; then echo "failed"; return; fi
  region="$(clean_region "$(curl "-${v}" -s --max-time "$TIMEOUT" -A "$UA_BROWSER" -X POST 'https://www.tiktok.com/passport/web/store_region/' 2>/dev/null | grep -o '"store_region":"[A-Za-z]*"' | head -n1 | cut -d'"' -f4)")"
  case "$url" in
    */about|*/status*|*landing*) echo "no $region" ;;
    *) echo "yes $region" ;;
  esac
}

SERVICES="netflix disney youtube chatgpt claude gemini tiktok"

service_label() {
  case "$1" in
    netflix) echo "Netflix" ;;
    disney) echo "Disney+" ;;
    youtube) echo "YouTube Premium" ;;
    chatgpt) echo "ChatGPT" ;;
    claude) echo "Claude" ;;
    gemini) echo "Gemini" ;;
    tiktok) echo "TikTok" ;;
  esac
}

has_stack() {
  curl "-$1" -s --max-time 6 -o /dev/null 'https://www.cloudflare.com/cdn-cgi/trace' 2>/dev/null
}

STACKS=""
case "$IP_MODE" in
  4) STACKS="4" ;;
  6) STACKS="6" ;;
  *)
    if has_stack 4; then STACKS="4"; fi
    if has_stack 6; then STACKS="${STACKS:+$STACKS }6"; fi
    ;;
esac

if [ -z "$STACKS" ]; then
  echo "[!] No working IPv4/IPv6 outbound connection detected." >&2
  exit 1
fi

STACK_JSON=""
for v in $STACKS; do
  echo "[*] IPv${v} unlock check..."
  ENTRIES=""
  for svc in $SERVICES; do
    # Disney+ 不支持 IPv6，直接跳过而不是报失败
    if [ "$svc" = "disney" ] && [ "$v" = "6" ]; then continue; fi
    result="$("check_${svc}" "$v")"
    status="${result%% *}"
    region=""
    if [ "$result" != "$status" ]; then region="${result#* }"; fi
    printf '  %-16s %s%s\n' "$(service_label "$svc"):" "$status" "${region:+ ($region)}"
    entry="\"${svc}\":{\"s\":\"${status}\",\"r\":\"${region}\"}"
    ENTRIES="${ENTRIES:+$ENTRIES,}${entry}"
  done
  STACK_JSON="${STACK_JSON:+$STACK_JSON,}\"v${v}\":{${ENTRIES}}"
done

json_escape() {
  printf '%s' "$1" | tr -d '\r\n' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

PAYLOAD="{\"id\":\"$(json_escape "$SERVER_ID")\",\"secret\":\"$(json_escape "$SECRET")\",\"unlock\":{${STACK_JSON}}}"

if [ "$DRY_RUN" -eq 1 ]; then
  printf '%s\n' "{\"unlock\":{${STACK_JSON}}}"
  exit 0
fi

echo "[*] Reporting to ${PANEL_URL}/api/unlock ..."
if RESP="$(curl -fsSL -A "$USER_AGENT" -X POST "${PANEL_URL}/api/unlock" -H "Content-Type: application/json" -d "$PAYLOAD")"; then
  echo "[+] Reported: ${RESP}"
else
  echo "[!] Report failed." >&2
  exit 1
fi
