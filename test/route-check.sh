#!/usr/bin/env bash
set -euo pipefail
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
unset CT_TARGET CU_TARGET CM_TARGET CT_BACKUPS CU_BACKUPS CM_BACKUPS
export LOG="$dir/calls"
cat > "$dir/nexttrace" <<'MOCK'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
if [[ -n ${SAMPLE:-} ]]; then echo "$SAMPLE"; exit; fi
if [[ ${HIDDEN_PRIMARY:-} == 1 && ${!#} == 210.22.97.1 ]]; then
  printf '1 *\n2 *\n17  210.22.97.1 AS17621 [CNCNET-SH]\n'
  exit
fi
case "${!#}" in
  202.96.209.133) echo '3 202.97.1.1 AS4134' ;;
  210.22.97.1)
    if [[ $1 == -T ]]; then echo '3 AS4134'; echo '4 AS4809'
    else echo 'permission denied' >&2; exit 1; fi ;;
  211.136.112.200) echo '2 AS4809'; exit 124 ;;
  211.136.17.107) echo 'traceroute to 59.43.1.1'; echo '1 * * *' ;;
  221.131.143.69) echo '3 221.183.55.1 AS9808' ;;
  *) echo '1 *' ;;
esac
MOCK
chmod +x "$dir/nexttrace"

check() {
  : > "$LOG"
  bash -s -- -nexttrace="$dir/nexttrace" -no-install -dry-run -v "$@" \
    < public/route-check.sh > "$dir/out" 2> "$dir/err"
  tail -1 "$dir/out"
}
trap 'cat "$dir/out" "$dir/err" "$LOG" >&2' ERR
json="$(check)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"CN2 GT","route_cm":"CMI"}'
test "$(wc -l < "$LOG")" -eq 7
grep -q 'permission denied' "$dir/err"
grep -q 'timeout' "$dir/err"
grep -q -- '-T -p 443 .* -q 2 .* 210.22.97.1' "$LOG"

json="$(check -cu=custom -cm=custom)"
test "$json" = '{"id":"","secret":"","route_ct":"163"}'
test "$(wc -l < "$LOG")" -eq 5
json="$(SAMPLE='3 202.97.1.1 AS4134' check)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"163","route_cm":"163"}'
test "$(wc -l < "$LOG")" -eq 3
json="$(SAMPLE='1 159.43.1.1 AS48090' check)"
test "$json" = '{"id":"","secret":""}'
test "$(wc -l < "$LOG")" -eq 12
json="$(SAMPLE=$'\033[32m3\033[0m AS4134\n4 AS4809' check)"
test "$json" = '{"id":"","secret":"","route_ct":"CN2 GT","route_cu":"CN2 GT","route_cm":"CN2 GT"}'
json="$(CU_BACKUPS='202.96.209.133' check -cu=custom -cm=custom)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"163"}'
grep -q 'no responding IPv4 hops' "$dir/err"
json="$(HIDDEN_PRIMARY=1 check -cm=custom)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"路由隐藏"}'
json="$(HIDDEN_PRIMARY=1 CU_BACKUPS=202.96.209.133 check -cm=custom)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"163"}'
json="$(SAMPLE=$'1 *\n17 210.22.97.1 AS4837' check -ct=210.22.97.1 -cm=210.22.97.1 -cu=210.22.97.1)"
test "$json" = '{"id":"","secret":"","route_ct":"路由隐藏","route_cu":"路由隐藏","route_cm":"路由隐藏"}'
json="$(SAMPLE=$'1 192.0.2.1\n17 210.22.97.1 AS4837' check -ct=210.22.97.1 -cm=210.22.97.1 -cu=210.22.97.1)"
test "$json" = '{"id":"","secret":""}'
json="$(SAMPLE=$'172.16.0.4 -> 59.43.1.1, 30 hops max\n1 *\n2 *' check -secret=dry-run-marker)"
test "$json" = '{"id":"","secret":""}'
test "$(grep -c 'no responding IPv4 hops' "$dir/err")" -eq 12
json="$(SAMPLE='  3.|-- 202.97.1.1' check -secret=dry-run-marker)"
test "$json" = '{"id":"","secret":"","route_ct":"163","route_cu":"163","route_cm":"163"}'
