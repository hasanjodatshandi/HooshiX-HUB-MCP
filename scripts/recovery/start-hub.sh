#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
ops="$root/ops"
runtime="$root/out/host-migration/parallel/runtime"
mount="$HOME/.local/share/hooshix-pilot-volume/mount"
state="$mount/hub-auth-next"
test "$(findmnt -rn --mountpoint "$mount" -o SOURCE,FSTYPE)" = '/dev/mapper/hooshix-pilot-private-db ext4'
test -d "$state" && test ! -L "$state" && test "$(stat -c '%a:%u' "$state")" = "700:$EUID"
python3 - "$state/ready" <<'PY'
from pathlib import Path
import sys
assert Path(sys.argv[1]).read_text().strip() in {"parallel-auth-verified-v1","parallel-auth-verified-v1\\n"}
PY
exec 9>"$state/parallel-gateway.lock"
flock -n 9
test -z "$(ss -Hltn '( sport = :45894 or sport = :45895 or sport = :45897 )')"
for service in hooshix-hub-auth-db hooshix-hub-auth-issuer; do
    test "$(docker inspect "$service" --format '{{index .Config.Labels "hooshix.scope"}} {{.State.Running}} {{len .HostConfig.PortBindings}}')" = 'hub-auth-next true 0'
done
test "$(docker network inspect hooshix-hub-auth-net --format '{{.Internal}}')" = true
ip=$(docker inspect hooshix-hub-auth-issuer --format '{{(index .NetworkSettings.Networks "hooshix-hub-auth-net").IPAddress}}')
python3 - "$ip" <<'PY'
import ipaddress,sys
ip=ipaddress.ip_address(sys.argv[1])
assert ip.version==4 and ip.is_private and not ip.is_loopback and not ip.is_link_local
PY
export HOOSHIX_PILOT_ISSUER_UPSTREAM="$ip:8080"
export HOOSHIX_HUB_CONFIG_FILE="$ops/hub-runtime.json"
export HOOSHIX_PILOT_SUBJECTS_FILE="$state/subjects"
export HOOSHIX_PILOT_DEVICE_STATE="$state/devices/state.json"
export HOOSHIX_REVOKED_ACCOUNTS_FILE="$state/revoked-accounts"
export HOOSHIX_ENABLE_FILE_READS=1
export HOOSHIX_ENABLE_FILE_WRITES=1
export HOOSHIX_ENABLE_FILE_EDITS=1
export HOOSHIX_ENABLE_FILE_DELETES=1
export HOOSHIX_ENABLE_FILE_LISTINGS=1
export HOOSHIX_ENABLE_TERMINAL=1
export HOOSHIX_ENABLE_PROJECTS=1
# Keep the user-selected default, but allow a deployment rollback to restore the previous mode.
export HOOSHIX_ENABLE_PROJECT_WORKSPACES="${HOOSHIX_ENABLE_PROJECT_WORKSPACES:-1}"
# Skip per-operation project mutation prompts only when explicitly enabled.
export HOOSHIX_SKIP_PROJECT_FILE_CONFIRMATION="${HOOSHIX_SKIP_PROJECT_FILE_CONFIRMATION:-1}"
# Keep Runner available after normal hub recovery; operators can explicitly opt out.
export HOOSHIX_ENABLE_BACKGROUND_RUNNER="${HOOSHIX_ENABLE_BACKGROUND_RUNNER:-1}"
export HOOSHIX_HUB_TOOL_STATE_DIR="$state/devices"
if [[ -f "$state/public-accounts.enabled" && ! -L "$state/public-accounts.enabled" &&
    "$(stat -c '%a:%u' "$state/public-accounts.enabled")" == "600:$EUID" ]]; then
    export HOOSHIX_PUBLIC_ACCOUNTS=1
else
    unset HOOSHIX_PUBLIC_ACCOUNTS
fi
caddy validate --config "$ops/Caddyfile.issuer-loopback" --adapter caddyfile
caddy run --config "$ops/Caddyfile.issuer-loopback" --adapter caddyfile &
relay=$!
nodepid=''
cleanup() {
    test -z "$nodepid" || kill "$nodepid" 2>/dev/null || true
    kill "$relay" 2>/dev/null || true
}
trap cleanup EXIT
for i in 1 2 3 4 5; do
    if curl --noproxy '*' -fsS --max-time 3 -H 'Host: hub.hooshix-agent.ir' -o /dev/null http://127.0.0.1:45897/realms/hooshix-hub/protocol/openid-connect/certs; then break; fi
    test "$i" -lt 5
    sleep 1
done
node "$runtime/out/server/start-hub.js" &
nodepid=$!
while kill -0 "$relay" 2>/dev/null && kill -0 "$nodepid" 2>/dev/null; do sleep 2; done
exit 1
