#!/usr/bin/env bash
set -euo pipefail

# The account console is public; admin routes require a direct loopback connection.
host=hub.hooshix-agent.ir
realm=/realms/hooshix-hub
config=/etc/caddy/Caddyfile
check_code() {
    local where=$1 path=$2 method=${3:-GET}
    local options=()
    local lan
    if [[ $where == local ]]; then options=(--resolve "$host:443:127.0.0.1")
    else
        lan=$(ip -o -4 addr show dev enp3s0 scope global | awk 'NR==1 {sub(/\/.*/,"",$4); print $4}')
        [[ -n $lan && $lan != 127.* ]] || return 1
        options=(--resolve "$host:443:$lan")
    fi
    curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}'     -X "$method" "${options[@]}" "https://$host$path"
}

candidate=$(mktemp /etc/caddy/.hooshix-console.XXXXXX)
trap 'rm -f -- "$candidate"' EXIT
python3 - "$config" "$candidate" <<'PY'
from pathlib import Path
import sys
source, candidate = map(Path, sys.argv[1:])
text = source.read_text()
anchor = 'hub.hooshix-agent.ir {\n'
assert text.count(anchor) == 1, 'Expected exactly one HooshiX host'
before, site = text.split(anchor, 1)
block, after = site.split('\n}', 1)
point = '\n\troute {'
assert block.count(point) == 1
assert '@publicAccountConsole' in block and '@localAdminConsole' in block, 'Expected current console configuration'
endpoint = '/realms/hooshix-hub/login-actions/registration'
assert endpoint not in block, 'Registration already configured; do not reapply'
point = '\n\troute {'
assert block.count(point)==1
matcher = '\n\t@localRegistration {\n\t\tremote_ip 127.0.0.1 ::1\n\t\tmethod GET POST\n\t\tpath ' + endpoint + '\n\t}'
block = block.replace(point, matcher + point, 1)
point='\n\t\treverse_proxy @localAdminConsole 127.0.0.1:45897'
assert block.count(point)==1
block=block.replace(point,'\n\t\treverse_proxy @localRegistration 127.0.0.1:45897'+point,1)
candidate.write_text(before + anchor + block + '\n}' + after)
PY
/usr/bin/caddy validate --config "$candidate" --adapter caddyfile
if [[ ${1:-} == --check ]]; then
    echo 'CONSOLE_CONFIG_VALID; NO_CHANGES'
    exit 0
fi
[[ $EUID -eq 0 ]] || { echo 'Run with sudo to apply.'; exit 1; }
[[ $(check_code public /admin/) == 404 && $(check_code public /realms/master/.well-known/openid-configuration) == 404 ]]
[[ $(check_code local /mcp POST) == 401 ]]
backup=$(mktemp /etc/caddy/Caddyfile.before-hooshix-registration-rehearsal.XXXXXX)
cp --preserve=mode,ownership -- "$config" "$backup"
rollback=1
cleanup() {
    local rc=$?
    trap - EXIT
    if [[ $rollback == 1 ]]; then
        echo 'Verification failed; restoring prior Caddy configuration.' >&2
        cp --preserve=mode,ownership -- "$backup" "$config"
        systemctl restart caddy || echo 'Caddy rollback requires administrator attention.' >&2
    fi
    rm -f -- "$candidate"
    exit "$rc"
}
trap cleanup EXIT
chmod --reference="$config" "$candidate"
chown --reference="$config" "$candidate"
mv -- "$candidate" "$config"
systemctl restart caddy
systemctl is-active --quiet caddy
[[ $(check_code local /mcp POST) == 401 ]]
[[ $(check_code public "$realm/account/") == 200 ]]
[[ $(check_code public "$realm/login-actions/registration") == 404 ]]
[[ $(check_code local /admin/hooshix-hub/console/) == 200 ]]
[[ $(check_code public /admin/) == 404 && $(check_code public /admin/hooshix-hub/console/) == 404 ]]
[[ $(check_code public /realms/master/.well-known/openid-configuration) == 404 ]]
rollback=0
echo 'REGISTRATION_REHEARSAL_ROUTE_LOCAL_ONLY; ADMIN_STILL_LOCAL; MCP_HEALTHY'
