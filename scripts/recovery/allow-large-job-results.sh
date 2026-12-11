#!/usr/bin/env bash
# Raise the Caddy request-body limit for /jobs/result to 32 MB so 10 MiB terminal
# and background-command results are accepted. Run with sudo.
set -Eeuo pipefail
config=/etc/caddy/Caddyfile
[[ $EUID -eq 0 ]] || { echo 'Run this with sudo.' >&2; exit 1; }
[[ -f $config ]] || { echo 'The Caddy configuration is missing.' >&2; exit 1; }
if ! grep -q 'max_size 197120' "$config"; then
  echo 'The 197120-byte job-result limit was not found; nothing changed.'
  exit 0
fi
backup=$(mktemp /etc/caddy/Caddyfile.before-large-results.XXXXXX)
cp --preserve=mode,ownership -- "$config" "$backup"
rollback=1
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $rollback == 1 ]]; then
    echo 'Verification failed; restoring the previous Caddy configuration.' >&2
    cp --preserve=mode,ownership -- "$backup" "$config"
    systemctl reload caddy || true
  fi
  rm -f -- "$backup"
  exit "$rc"
}
trap cleanup EXIT
python3 - "$config" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
text = path.read_text()
assert text.count("max_size 197120") == 1
path.write_text(text.replace("max_size 197120", "max_size 32MB", 1))
PY
/usr/bin/caddy validate --config "$config" --adapter caddyfile
systemctl reload caddy
systemctl is-active --quiet caddy
[[ $(curl -sS --max-time 3 http://127.0.0.1:2019/config/apps/http/servers/srv0/routes/3/handle/0/routes/0/handle/0/routes/0/handle/0/max_size) == 33554432 ]]
rollback=0
echo 'CADDY_JOB_RESULT_LIMIT_32MB'
