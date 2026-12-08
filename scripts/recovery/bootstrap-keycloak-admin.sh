#!/usr/bin/env bash
set -euo pipefail
live=hooshix-hub-auth-issuer
db=hooshix-hub-auth-db
network=hooshix-hub-auth-net
helper=hooshix-hub-admin-recovery
username=hooshix-recovery-admin
host=hub.hooshix-agent.ir
[[ $(docker inspect "$live" --format '{{index .Config.Labels "hooshix.scope"}} {{.State.Running}} {{.HostConfig.AutoRemove}} {{len .HostConfig.PortBindings}}') == 'hub-auth-next true false 0' ]]
[[ $(docker inspect "$db" --format '{{index .Config.Labels "hooshix.scope"}} {{.State.Running}} {{len .HostConfig.PortBindings}}') == 'hub-auth-next true 0' ]]
[[ $(docker network inspect "$network" --format '{{.Internal}}') == true ]]
if docker container inspect "$helper" >/dev/null 2>&1; then
    echo 'STOP: a bootstrap helper already exists.' >&2
    exit 1
fi
image=$(docker inspect "$live" --format '{{.Image}}')
run_user=$(docker inspect "$live" --format '{{.Config.User}}')
old_ip=$(docker inspect "$live" --format '{{(index .NetworkSettings.Networks "hooshix-hub-auth-net").IPAddress}}')
docker exec "$live" test -r /run/hooshix/db-password
check_issuer() {
    curl -fsS --noproxy '*' --max-time 3 -H "Host: $host"     http://127.0.0.1:45897/realms/hooshix-hub/.well-known/openid-configuration >/dev/null
}
check_issuer
if [[ ${1:-} == --check ]]; then
    echo 'RECOVERY_PREFLIGHT_OK; NO_CHANGES'
    exit 0
fi
[[ -t 0 ]] || { echo 'Run from an interactive Quantum terminal.' >&2; exit 1; }
mapfile -t raw_env < <(docker inspect "$live" --format '{{range .Config.Env}}{{println .}}{{end}}')
args=()
for line in "${raw_env[@]}"; do
    case ${line%%=*} in
        KC_DB|KC_DB_URL|KC_DB_USERNAME) args+=(--env "$line");;
    esac
done
[[ ${#args[@]} == 6 ]]
unset raw_env line
IFS= read -rsp 'New temporary admin password (at least 16 characters): ' pw
printf '\n'
IFS= read -rsp 'Repeat the password: ' confirmation
printf '\n'
[[ $pw == "$confirmation" && ${#pw} -ge 16 ]] || { echo 'Passwords differ or too short; nothing changed.' >&2; exit 1; }
unset confirmation
recover() {
    local rc=$?
    trap - EXIT INT TERM
    unset pw
    if docker container inspect "$helper" >/dev/null 2>&1; then
        docker rm -f "$helper" >/dev/null || true
    fi
    if ! docker start "$live" >/dev/null; then
        echo 'STOP: automatic restart failed; do not rerun.' >&2
        exit 1
    fi
    local ip
    ip=$(docker inspect "$live" --format '{{(index .NetworkSettings.Networks "hooshix-hub-auth-net").IPAddress}}')
    if [[ $ip != "$old_ip" ]]; then
        echo 'STOP: issuer endpoint changed; relay needs recovery. Do not rerun.' >&2
        exit 1
    fi
    for i in {1..35}; do
        if check_issuer 2>/dev/null; then
            if [[ $rc -eq 0 ]]; then echo "TEMP_ADMIN_READY; ISSUER_HEALTHY; USERNAME=$username"
            else echo 'BOOTSTRAP_NOT_CONFIRMED; ISSUER_HEALTHY' >&2
            fi
            exit "$rc"
        fi
        sleep 2
    done
    echo 'STOP: issuer startup not verified; do not rerun.' >&2
    exit 1
}
trap recover EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker stop --time 30 "$live" >/dev/null
printf '%s\n' "$pw" | docker run --rm -i --name "$helper" --network "$network"   --user "$run_user" --volumes-from "$live:ro" "${args[@]}" --entrypoint /bin/bash "$image"   -ec 'IFS= read -r KC_RECOVERY_PASSWORD; export KC_RECOVERY_PASSWORD
       KC_DB_PASSWORD=$(cat /run/hooshix/db-password); export KC_DB_PASSWORD
exec /opt/keycloak/bin/kc.sh bootstrap-admin user --username "$1" --password:env KC_RECOVERY_PASSWORD --no-prompt' _ "$username"
unset pw
