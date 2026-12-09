#!/usr/bin/env bash
# Start the hub after the encrypted volume is unlocked; do not restart a healthy hub.
set -Eeuo pipefail
umask 077
root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
base="$HOME/.local/share/hooshix-pilot-volume/mount"
state="$base/hub-auth-next"
runtime="$root/out/host-migration/parallel"
db=hooshix-hub-auth-db
issuer=hooshix-hub-auth-issuer
host=hub.hooshix-agent.ir
mode="${1:-}"
[[ -z "$mode" || "$mode" == --check-only ]] || { echo "Usage: $0 [--check-only]"; exit 2; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
correct_mount() { [[ "$(findmnt -rn --mountpoint "$base" -o SOURCE,FSTYPE)" == '/dev/mapper/hooshix-pilot-private-db ext4' ]]; }
healthy() {
    curl --noproxy '*' -fsS --max-time 4 --resolve "$host:443:127.0.0.1" "https://$host/.well-known/oauth-protected-resource/mcp" |
    /usr/bin/python3 -c 'import json,sys;d=json.load(sys.stdin);assert d["resource"]=="https://hub.hooshix-agent.ir/mcp" and d["authorization_servers"]==["https://hub.hooshix-agent.ir/realms/hooshix-hub"]' &&
    curl --noproxy '*' -fsS --max-time 4 --resolve "$host:443:127.0.0.1" "https://$host/realms/hooshix-hub/.well-known/openid-configuration" |
    /usr/bin/python3 -c 'import json,sys;d=json.load(sys.stdin);assert d["issuer"]=="https://hub.hooshix-agent.ir/realms/hooshix-hub" and d["scopes_supported"] in [["openid","mcp:status:read"],["openid","mcp:status:read","mcp:files:read"],["openid","mcp:status:read","mcp:files:read","mcp:files:write"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit","mcp:files:delete"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit","mcp:files:delete","mcp:files:list"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit","mcp:files:delete","mcp:files:list","mcp:terminal:shell"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit","mcp:files:delete","mcp:files:list","mcp:terminal:shell","mcp:projects:read","mcp:projects:write"],["openid","mcp:status:read","mcp:files:read","mcp:files:write","mcp:files:edit","mcp:files:delete","mcp:files:list","mcp:terminal:shell","mcp:runner:run","mcp:projects:read","mcp:projects:write"]]'
}
if ! correct_mount; then
    [[ "$mode" != --check-only ]] || fail 'Storage is locked; check-only changed nothing.'
    bash ops/unlock-encrypted-volume.sh
fi
correct_mount || fail 'The expected encrypted filesystem is not mounted.'
[[ -d "$state" && ! -L "$state" && "$(stat -c '%a:%u' "$state")" == "700:$EUID" ]] || fail 'The prepared encrypted hub state is missing.'
for f in ready subjects db-password devices/state.json; do
    [[ -f "$state/$f" && ! -L "$state/$f" && "$(stat -c '%a:%u' "$state/$f")" == "600:$EUID" ]] || fail 'A required private hub file is missing or unsafe.'
done
[[ -x scripts/recovery/start-hub.sh && -f "$runtime/runtime/out/server/start-hub.js" && -f ops/hub-runtime.json && -f ops/Caddyfile.issuer-loopback ]] || fail 'The separate hub runtime is missing.'
for service in "$db" "$issuer"; do
    [[ "$(docker inspect "$service" --format '{{index .Config.Labels "hooshix.scope"}} {{len .HostConfig.PortBindings}}')" == 'hub-auth-next 0' ]] || fail 'A container has unexpected scope; nothing was stopped.'
done
[[ "$(docker network inspect hooshix-hub-auth-net --format '{{.Internal}}')" == true ]] || fail 'The private network is missing.'
if healthy; then
    echo 'HUB_ALREADY_HEALTHY_NO_RESTART'
    exit 0
fi
[[ "$mode" != --check-only ]] || fail 'Hub health check did not pass; check-only changed nothing.'
for service in "$db" "$issuer"; do
    if [[ "$(docker inspect "$service" --format '{{.State.Running}}')" != true ]]; then docker start "$service" >/dev/null; fi
    if [[ "$service" == "$db" ]]; then
        for i in {1..20}; do
            if docker exec "$db" pg_isready -U postgres -d hooshix_keycloak >/dev/null 2>&1; then break; fi
            [[ "$i" != 20 ]] || fail 'The prepared database did not become ready.'
            sleep 1
        done
    fi
done
ip=$(docker inspect "$issuer" --format '{{(index .NetworkSettings.Networks "hooshix-hub-auth-net").IPAddress}}')
/usr/bin/python3 - "$ip" <<'PY'
import ipaddress,sys
ip=ipaddress.ip_address(sys.argv[1]);assert ip.version==4 and ip.is_private and not ip.is_loopback and not ip.is_link_local
PY
for i in {1..35}; do
    if curl --noproxy '*' -fsS --max-time 2 -H "Host: $host" -o /dev/null "http://$ip:8080/realms/hooshix-hub/protocol/openid-connect/certs"; then break; fi
    [[ "$i" != 35 ]] || fail 'The identity service did not become ready.'
    sleep 1
done
if [[ -z "$(ss -Hltn '( sport = :45894 or sport = :45895 or sport = :45897 )')" ]]; then
    nohup bash scripts/recovery/start-hub.sh >> "$state/gateway.log" 2>&1 </dev/null &
fi
for i in {1..10}; do
    if healthy; then echo 'HUB_RECOVERED'; exit 0; fi
    sleep 1
done
fail 'Public health check failed. Running processes were not restarted by this script.'
