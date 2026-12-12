#!/usr/bin/env bash
# Build the current source and deploy it to the live hub.
# --check stages and smoke-tests the build without touching the live process.
# --apply swaps the live runtime, restarts the hub, verifies health, and rolls back on failure.
set -Eeuo pipefail
umask 077

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"

mode=${1:---check}
case "$mode" in
    --check | --apply) ;;
    *) echo "Usage: $0 [--check|--apply]" >&2; exit 2 ;;
esac

p="$root/out/host-migration/parallel"
live="$p/runtime"
mount="$HOME/.local/share/hooshix-pilot-volume/mount"
state="$mount/hub-auth-next"
host=hub.hooshix-agent.ir
live_ports='( sport = :45894 or sport = :45895 or sport = :45897 )'
stage_ports='( sport = :45914 or sport = :45915 or sport = :45917 )'

runner=${HOOSHIX_ENABLE_BACKGROUND_RUNNER:-1}
[[ $runner == 0 || $runner == 1 ]] || {
    echo 'HOOSHIX_ENABLE_BACKGROUND_RUNNER must be 0 or 1.' >&2
    exit 2
}
project_workspaces=${HOOSHIX_ENABLE_PROJECT_WORKSPACES:-1}
[[ $project_workspaces == 0 || $project_workspaces == 1 ]] || {
    echo 'HOOSHIX_ENABLE_PROJECT_WORKSPACES must be 0 or 1.' >&2
    exit 2
}

fail() { printf '%s\n' "$*" >&2; exit 1; }
healthy() {
    curl --noproxy '*' -fsS --max-time 4 --resolve "$host:443:127.0.0.1" \
    "https://$host/.well-known/oauth-protected-resource/mcp" |
    /usr/bin/python3 -c 'import json,sys;d=json.load(sys.stdin);assert d["resource"]=="https://hub.hooshix-agent.ir/mcp"'
}

binding_route_is_protected() {
    [[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 4 \
    --resolve "$host:443:127.0.0.1" -X POST "https://$host/project-folders/bind") == 401 ]]
}

runner_routes_are_protected() {
    local base=$1 route
    shift
    for route in enroll poll report; do
        [[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 4             "$@" -X POST "$base/runner/$route") == 401 ]] || return 1
    done
}

# Preflight: private state, healthy live runtime, and a known-good process to replace.
[[ "$(findmnt -rn --mountpoint "$mount" -o SOURCE,FSTYPE)" == '/dev/mapper/hooshix-pilot-private-db ext4' ]] ||
fail 'The encrypted volume is not mounted.'
[[ -d "$state" && ! -L "$state" && "$(stat -c '%a:%u' "$state")" == "700:$EUID" ]] ||
fail 'The hub state directory is missing or not private.'
[[ -f "$live/out/server/start-hub.js" && -d "$live/node_modules" ]] ||
fail 'The live runtime is incomplete.'
[[ -x node_modules/.bin/tsc ]] || fail 'TypeScript is not installed.'
[[ -z "$(ss -Hltn "$stage_ports")" ]] || fail 'The staging ports are already in use.'
healthy || fail 'The live hub is not healthy; run recover-hub.sh first, then retry.'

oldpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
[[ $oldpid =~ ^[0-9]+$ && -O /proc/$oldpid ]] ||
fail 'The live hub process was not found or is not owned by this user.'
oldscript=$(tr '\000' '\n' <"/proc/$oldpid/cmdline" | grep 'start-hub\.js$' || true)
[[ -n $oldscript && $(realpath -- "$oldscript") == "$live/out/server/start-hub.js" ]] ||
fail 'The process on :45895 is not the expected hub.'
oldparent=$(ps -o ppid= -p "$oldpid" | tr -d ' ')
old_runner=0
if grep -zFxq 'HOOSHIX_ENABLE_BACKGROUND_RUNNER=1' "/proc/$oldpid/environ"; then
    old_runner=1
fi
old_workspaces=0
if grep -zFxq 'HOOSHIX_ENABLE_PROJECT_WORKSPACES=1' "/proc/$oldpid/environ"; then
    old_workspaces=1
fi
if [[ $project_workspaces == 1 ]] && ! binding_route_is_protected; then
    [[ $mode == --check ]] ||
    fail 'Caddy must forward authenticated POST /project-folders/bind before deploying project workspaces.'
    echo 'PROJECT_BINDING_PROXY_PENDING; LIVE_UNCHANGED'
fi

# Build into an isolated directory so the repository's out/ and the live runtime stay untouched.
stage=$(mktemp -d "$p/.latest-stage.XXXXXX")
old="$p/.previous-out-${stage##*.}"
mkdir -m 700 "$stage/device"
printf '%s\n' '{"version":1,"devices":[],"claims":[]}' >"$stage/device/state.json"
: >"$stage/device/revoked-accounts"
chmod 600 "$stage/device/state.json" "$stage/device/revoked-accounts"
node_modules/.bin/tsc -p tsconfig.json --outDir "$stage/out"
[[ -f "$stage/out/server/start-hub.js" && -f "$stage/out/mcp-server.js" ]] ||
fail 'The staged build is incomplete.'
grep -Fq '"device_status"' "$stage/out/server/tools/device-status.js" ||
fail 'The staged build does not register device_status.'
/usr/bin/python3 - ops/hub-runtime.json "$stage/runtime.json" <<'PY'
import json, sys
from pathlib import Path
source, destination = map(Path, sys.argv[1:])
config = json.loads(source.read_text())
config.update(devicePort=45914, mcpPort=45915, relayPort=45917)
destination.write_text(json.dumps(config))
PY
# Ship the locked runtime dependencies with this build so rollback swaps code and drivers together.
cp -- package.json package-lock.json "$stage/"
npm ci --prefix "$stage" --omit=dev --ignore-scripts --no-audit --no-fund
mv -- "$stage/node_modules" "$stage/out/node_modules"

staged_pid=''
remove_stage() {
    case "${stage:-}" in
        "$p"/.latest-stage.*) rm -rf -- "$stage" ;;
    esac
}
stop_staged() {
    [[ -z $staged_pid ]] && return 0
    kill -TERM "$staged_pid" 2>/dev/null || true
    wait "$staged_pid" 2>/dev/null || true
    staged_pid=''
}

# Smoke-test the staged hub on alternate ports before touching the live one.
HOOSHIX_HUB_CONFIG_FILE="$stage/runtime.json" \
HOOSHIX_PILOT_DEVICE_STATE="$stage/device/state.json" \
HOOSHIX_REVOKED_ACCOUNTS_FILE="$stage/device/revoked-accounts" \
HOOSHIX_PUBLIC_ACCOUNTS=1 \
HOOSHIX_ENABLE_BACKGROUND_RUNNER="$runner" \
HOOSHIX_ENABLE_PROJECT_WORKSPACES="$project_workspaces" \
HOOSHIX_ENABLE_FILE_READS="$project_workspaces" \
HOOSHIX_ENABLE_FILE_WRITES="$project_workspaces" \
HOOSHIX_ENABLE_FILE_EDITS="$project_workspaces" \
HOOSHIX_ENABLE_FILE_DELETES="$project_workspaces" \
HOOSHIX_ENABLE_FILE_LISTINGS="$project_workspaces" \
node "$stage/out/server/start-hub.js" >"$stage/check.log" 2>&1 &
staged_pid=$!
ok=0
for _ in {1..15}; do
    kill -0 "$staged_pid" 2>/dev/null || break
    if curl -fsS --max-time 2 http://127.0.0.1:45915/.well-known/oauth-protected-resource/mcp 2>/dev/null |
    grep -q 'mcp:status:read'; then
        ok=1
        break
    fi
    sleep 1
done
if [[ $ok != 1 ]]; then
    tail -n 20 "$stage/check.log" >&2 || true
    stop_staged
    remove_stage
    fail 'The staged hub did not start.'
fi
meta=$(curl -fsS --max-time 2 http://127.0.0.1:45915/.well-known/oauth-protected-resource/mcp)
if ! grep -q 'mcp:terminal:shell' <<<"$meta"; then
  stop_staged
  remove_stage
  fail 'The staged hub did not advertise the terminal scope.'
fi
if [[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 -X POST http://127.0.0.1:45915/mcp) != 401 ]]; then
  stop_staged
  remove_stage
  fail 'The staged MCP endpoint did not reject an unauthenticated request.'
fi
if [[ $runner == 1 ]]; then
    if ! grep -Fq 'mcp:runner:run' <<<"$meta" ||
        ! runner_routes_are_protected http://127.0.0.1:45914; then
        stop_staged
        remove_stage
        fail 'The staged Background Runner checks did not pass.'
    fi
    echo 'STAGED_BACKGROUND_RUNNER_OK'
fi
if [[ $project_workspaces == 1 ]]; then
  if ! grep -q 'mcp:files:read' <<<"$meta" ||
    ! grep -q 'mcp:files:delete' <<<"$meta" || ! grep -q 'mcp:files:edit' <<<"$meta" || ! grep -q 'mcp:files:list' <<<"$meta" ||
    ! grep -q 'mcp:files:write' <<<"$meta" || ! grep -q 'mcp:projects:read' <<<"$meta" ||
    [[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 -X POST \
      http://127.0.0.1:45914/project-folders/bind) != 401 ]]; then
    stop_staged
    remove_stage
    fail 'The staged project workspace checks did not pass.'
  fi
  echo 'STAGED_PROJECT_WORKSPACES_OK'
fi
stop_staged
echo 'STAGED_BUILD_OK'

if [[ $mode == --check ]]; then
  remove_stage
  echo 'LATEST_DEPLOY_STAGING_OK; LIVE_UNCHANGED'
  exit 0
fi

changed=0
finish() {
  local rc=$?
  trap - EXIT INT TERM
  stop_staged
  if [[ $changed == 1 ]]; then
    echo 'ROLLING_BACK_LATEST_DEPLOY' >&2
    newpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
    if [[ $newpid =~ ^[0-9]+$ && $newpid != "$oldpid" ]] &&
      tr '\000' '\n' <"/proc/$newpid/cmdline" | grep -Fxq "$live/out/server/start-hub.js"; then
      kill -TERM "$newpid" || true
    fi
    for _ in {1..20}; do
      [[ -z $(ss -Hltn "$live_ports") ]] && break
      sleep 1
    done
    if [[ -d "$live/out" ]]; then mv -- "$live/out" "$p/.failed-out-${stage##*.}-$$"; fi
    if [[ -d "$old" ]]; then mv -- "$old" "$live/out"; fi
    HOOSHIX_ENABLE_BACKGROUND_RUNNER="$old_runner" HOOSHIX_ENABLE_PROJECT_WORKSPACES="$old_workspaces" bash scripts/recovery/recover-hub.sh || echo 'ROLLBACK_HEALTH_NOT_CONFIRMED' >&2
    exit 1
  fi
  if [[ $rc -eq 0 ]]; then remove_stage; fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

kill -TERM "$oldpid"
for _ in {1..20}; do
  if [[ -z $(ss -Hltn "$live_ports") ]] && ! kill -0 "$oldparent" 2>/dev/null; then break; fi
  sleep 1
done
if kill -0 "$oldparent" 2>/dev/null; then fail 'The previous hub launcher did not exit.'; fi
[[ -z $(ss -Hltn "$live_ports") ]] || fail 'The live hub did not stop cleanly.'

mv -- "$live/out" "$old"
mv -- "$stage/out" "$live/out"
changed=1
HOOSHIX_ENABLE_BACKGROUND_RUNNER="$runner" HOOSHIX_ENABLE_PROJECT_WORKSPACES="$project_workspaces" bash scripts/recovery/recover-hub.sh
healthy || fail 'The updated hub is not answering public health checks.'

newpid=$(ss -Hltnp 'sport = :45895' | sed -n 's/.*"node[^"]*",pid=\([0-9][0-9]*\).*/\1/p')
[[ $newpid =~ ^[0-9]+$ && $newpid != "$oldpid" && -O /proc/$newpid ]] ||
  fail 'The new hub process was not found.'
grep -zFxq "HOOSHIX_ENABLE_PROJECT_WORKSPACES=$project_workspaces" "/proc/$newpid/environ" ||
  fail 'The new hub did not inherit the requested project workspace mode.'
if [[ $project_workspaces == 1 ]]; then
  binding_route_is_protected || fail 'The project binding route is not protected.'
fi
grep -Fq '"device_status"' "$live/out/server/tools/device-status.js" ||
  fail 'The deployed code does not register device_status.'
[[ $(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 -X POST http://127.0.0.1:45895/mcp) == 401 ]] ||
  fail 'The deployed MCP endpoint did not reject an unauthenticated request.'
if [[ $runner == 1 ]]; then
    curl --noproxy '*' -fsS --max-time 4 --resolve "$host:443:127.0.0.1"       "https://$host/.well-known/oauth-protected-resource/mcp" |
      grep -Fq 'mcp:runner:run' || fail 'The live MCP does not advertise Runner.'
    runner_routes_are_protected "https://$host" --resolve "$host:443:127.0.0.1" ||
      fail 'The live Runner routes are not protected.'
    echo 'LIVE_BACKGROUND_RUNNER_OK'
fi
changed=0
remove_stage
echo "LATEST_DEPLOYED; HUB_HEALTHY; PREVIOUS_OUT=$(basename "$old")"
