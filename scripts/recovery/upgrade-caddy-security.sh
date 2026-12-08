#!/usr/bin/env bash
# Install the preverified Caddy update, preserving configuration and a rollback package.
set -Eeuo pipefail
umask 077
package_dir=/home/coder/.cache/hooshix-caddy-upgrade.RkPFbS
config=/etc/caddy/Caddyfile
host=hub.hooshix-agent.ir
old_version=2.6.2-14
new_version=2.11.9
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -- "$package_dir/caddy_2.11.9_amd64.deb" "$work/new.deb"
cp -- "$package_dir/caddy_2.6.2-14_amd64.deb" "$work/old.deb"
printf '%s  %s\n' \
bbea4aeaadc86b233c168cc33bad9daa1cbce756dc08949b783b45398f8e65cb "$work/new.deb" \
bbde32d3732a999a447b9479c8b4732225c5627f859fd7d68a3230fafc1281bd "$work/old.deb" | sha256sum --status -c
dpkg-deb -x "$work/new.deb" "$work/extract"
"$work/extract/usr/bin/caddy" validate --config "$config" --adapter caddyfile
healthy() {
    local account meta
    account=$(curl -fsS --noproxy '*' --resolve "$host:443:127.0.0.1" --max-time 3 -o /dev/null -w '%{http_code}' "https://$host/realms/hooshix-hub/account/") || return
    meta=$(curl -fsS --noproxy '*' --resolve "$host:443:127.0.0.1" --max-time 3 "https://$host/.well-known/oauth-protected-resource/mcp") || return
    [[ $account == 200 && $meta == *mcp:status:read* ]]
}
healthy
if [[ ${1:-} == --check ]]; then
    echo 'CADDY_SECURITY_UPDATE_PREFLIGHT_OK; NO_CHANGES'
    exit 0
fi
[[ $EUID -eq 0 ]] || { echo 'Run with sudo to install.' >&2; exit 1; }
[[ $(dpkg-query -W -f='${Version}' caddy) == "$old_version" ]]
backup=$(mktemp /etc/caddy/Caddyfile.before-security-update.XXXXXX)
cp --preserve=mode,ownership -- "$config" "$backup"
rollback=1
finish() {
    local rc=$?
    trap - EXIT
    if [[ $rollback == 1 ]]; then
        echo 'Verification failed; restoring prior Caddy package and settings.' >&2
        apt-get -y --allow-downgrades --no-download --no-install-recommends -o Dpkg::Options::=--force-confold install "$work/old.deb" || true
        cp --preserve=mode,ownership -- "$backup" "$config"
        systemctl restart caddy || true
        healthy && echo 'CADDY_ROLLBACK_HEALTHY' || echo 'CADDY_ROLLBACK_HEALTH_NOT_CONFIRMED' >&2
    fi
    rm -rf -- "$work"
    exit "$rc"
}
trap finish EXIT
apt-get -y --no-download --no-install-recommends -o Dpkg::Options::=--force-confold install "$work/new.deb"
[[ $(dpkg-query -W -f='${Version}' caddy) == "$new_version" ]]
cmp -s "$backup" "$config"
systemctl restart caddy
systemctl is-active --quiet caddy
healthy
lan=$(ip -o -4 addr show dev enp3s0 scope global | awk 'NR==1 {sub(/\/.*/,"",$4); print $4}')
[[ -n $lan && $lan != 127.* ]]
[[ $(curl -sS --noproxy '*' --resolve "$host:443:$lan" --max-time 3 -o /dev/null -w '%{http_code}' "https://$host/admin/") == 404 ]]
rollback=0
echo 'CADDY_SECURITY_PATCHED; HUB_HEALTHY; ADMIN_STILL_LOCAL'
