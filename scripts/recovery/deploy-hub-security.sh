#!/usr/bin/env bash
# Deploy defensive hub controls without restarting Caddy, Keycloak, or PostgreSQL.
set -Eeuo pipefail
umask 077
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
p="$root/out/host-migration/parallel"
live="$p/runtime"
state="$HOME/.local/share/hooshix-pilot-volume/mount/hub-auth-next"
launcher="$root/scripts/recovery/start-hub.sh"
host=hub.hooshix-agent.ir
flag="$state/public-accounts.enabled"
[[ -f "$flag" && ! -L "$flag" ]]
revoked="$state/revoked-accounts"
[[ -f "$live/out/server/start-hub.js" && -d "$live/node_modules" ]]
[[ -f out/server/account-access.js ]]
grep -q HOOSHIX_PUBLIC_ACCOUNTS out/server/start-hub.js
grep -q HOOSHIX_REVOKED_ACCOUNTS_FILE out/server/start-hub.js
bash scripts/recovery/recover-hub.sh --check-only
oldpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
[[ $oldpid =~ ^[0-9]+$ ]]
oldscript=$(tr '\000' '\n' < "/proc/$oldpid/cmdline" | grep 'start-hub\.js$')
[[ $(realpath -- "$oldscript") == "$live/out/server/start-hub.js" ]]
[[ -O /proc/$oldpid ]]
stage=$(mktemp -d "$p/.public-stage.XXXXXX")
old="$p/.previous-out-${stage##*.}"
parent_before="$stage/launcher.before"
state_before="$state/devices/.before-public-accounts-${stage##*.}"
cp -- "$launcher" "$parent_before"
public_https() {
    curl -fsS --noproxy '*' --resolve "$host:443:127.0.0.1" --max-time 2 "https://$host/.well-known/oauth-protected-resource/mcp" |
    grep -q 'mcp:status:read'
}
relay_pid=''
changed=0
finish() {
    local rc=$?
    trap - EXIT INT TERM
    if [[ -n $relay_pid ]]; then kill "$relay_pid" 2>/dev/null || true; wait "$relay_pid" 2>/dev/null || true; fi
    if [[ $changed == 1 ]]; then
        echo 'ROLLING_BACK_HUB_SECURITY_CONTROLS' >&2
        newpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
        if [[ $newpid =~ ^[0-9]+$ && $newpid != "$oldpid" ]] && tr '\000' '\n' < "/proc/$newpid/cmdline" | grep -Fxq "$live/out/server/start-hub.js"; then
            kill -TERM "$newpid" || true
        fi
        cp --preserve=mode -- "$parent_before" "$launcher"
        if [[ -d "$old" ]]; then
            if [[ -d "$live/out" ]]; then mv -- "$live/out" "$stage/out.failed"; fi
            mv -- "$old" "$live/out"
        fi
        for _ in {1..15}; do
            [[ -z $(ss -Hltn '( sport = :45894 or sport = :45895 or sport = :45897 )') ]] && break
            sleep 1
        done
        if [[ -f "$state_before" && -z $(ss -Hltn 'sport = :45894') ]]; then
            cp -p -- "$state_before" "$state/devices/state.json.rollback"
            mv -- "$state/devices/state.json.rollback" "$state/devices/state.json"
        fi
        bash scripts/recovery/recover-hub.sh || echo 'ROLLBACK_HEALTH_NOT_CONFIRMED' >&2
        exit 1
    fi
    if [[ $rc -eq 0 ]]; then rm -rf -- "$stage"; fi
    exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$stage/out" "$stage/device"
cp -a -- out/server out/mcp-server.js out/mcp-access.js out/device-job-config.json "$stage/out/"
# Keep the already-installed ChatGPT app's tool name in this release.
python3 - "$stage/out/server/tools/device-status.js" <<'PY2'
from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
a='registerTool("device_status",'
assert s.count(a)==1
p.write_text(s.replace(a,'registerTool("preview_status",',1))
PY2
ln -s -- "$live/node_modules" "$stage/node_modules"
cp -- "$live/package.json" "$stage/package.json"
printf '%s\n' '{"version":1,"devices":[],"claims":[]}' >"$stage/device/state.json"
: >"$stage/device/revoked-accounts"
python3 - ops/hub-runtime.json "$stage/runtime.json" <<'PY'
import json,sys
from pathlib import Path
src,dst=map(Path,sys.argv[1:])
v=json.loads(src.read_text())
v.update(devicePort=45914,mcpPort=45915)
dst.write_text(json.dumps(v))
PY
[[ -z $(ss -Hltn '( sport = :45914 or sport = :45915 )') ]]
HOOSHIX_HUB_CONFIG_FILE="$stage/runtime.json" HOOSHIX_PILOT_DEVICE_STATE="$stage/device/state.json" HOOSHIX_REVOKED_ACCOUNTS_FILE="$stage/device/revoked-accounts" HOOSHIX_PUBLIC_ACCOUNTS=1 node "$stage/out/server/start-hub.js" >"$stage/check.log" 2>&1 &
relay_pid=$!
ok=0
for _ in {1..12}; do
    if ! kill -0 "$relay_pid" 2>/dev/null; then break; fi
    if curl -fsS --max-time 2 http://127.0.0.1:45915/.well-known/oauth-protected-resource/mcp | grep -q 'mcp:status:read'; then ok=1; break; fi
    sleep 1
done
if [[ $ok != 1 ]]; then tail -n 12 "$stage/check.log"; exit 1; fi
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 -X POST http://127.0.0.1:45915/mcp) == 401 ]]
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:45915/internal/identity-admission/registration) == 204 ]]
kill -TERM "$relay_pid"
wait "$relay_pid" 2>/dev/null || true
relay_pid=''
if [[ ${1:-} == --check ]]; then echo 'HUB_SECURITY_STAGING_OK; LIVE_UNCHANGED'; exit 0; fi
[[ ${1:-} == --apply ]] || exit 2
changed=1
python3 - "$launcher" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
a='export HOOSHIX_PILOT_DEVICE_STATE="$state/devices/state.json"'
assert s.count(a)==1 and 'HOOSHIX_REVOKED_ACCOUNTS_FILE' not in s
p.write_text(s.replace(a,a+'\nexport HOOSHIX_REVOKED_ACCOUNTS_FILE="$state/revoked-accounts"'))
PY
bash -n "$launcher"
if [[ ! -e "$revoked" && ! -L "$revoked" ]]; then ( set -o noclobber; : >"$revoked" ); fi
[[ -f "$revoked" && ! -L "$revoked" && "$(stat -c '%a:%u' "$revoked")" == "600:$EUID" ]]
kill -TERM "$oldpid"
for _ in {1..16}; do
    [[ -z $(ss -Hltn '( sport = :45894 or sport = :45895 or sport = :45897 )') ]] && break
    sleep 1
done
[[ -z $(ss -Hltn '( sport = :45894 or sport = :45895 or sport = :45897 )') ]]
cp -p -- "$state/devices/state.json" "$state_before"
mv -- "$live/out" "$old"
mv -- "$stage/out" "$live/out"
bash scripts/recovery/recover-hub.sh
public_https
newpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
[[ $newpid =~ ^[0-9]+$ && $newpid != "$oldpid" ]]
grep -zFxq 'HOOSHIX_PUBLIC_ACCOUNTS=1' "/proc/$newpid/environ"
grep -zFxq "HOOSHIX_REVOKED_ACCOUNTS_FILE=$revoked" "/proc/$newpid/environ"
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:45895/internal/identity-admission/registration) == 204 ]]
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 -X POST http://127.0.0.1:45895/mcp) == 401 ]]
changed=0
echo 'HUB_SECURITY_DEPLOYED; TOOL_NAME_RETAINED; HUB_HEALTHY'
