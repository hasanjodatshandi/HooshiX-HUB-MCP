#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
mount="$HOME/.local/share/hooshix-pilot-volume/mount"
test "$(findmnt -rn --mountpoint "$mount" -o SOURCE,FSTYPE)" = '/dev/mapper/hooshix-pilot-private-db ext4'
db=hooshix-hub-auth-db
test "$(docker inspect "$db" --format '{{index .Config.Labels "hooshix.scope"}} {{.State.Running}}')" = 'hub-auth-next true'
mkdir -p "$mount/hub-backups"
test "$(stat -c '%a:%u' "$mount/hub-backups")" = "700:$EUID" && test ! -L "$mount/hub-backups"
tmp=$(mktemp "$mount/hub-backups/.hub-auth.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
docker exec "$db" pg_dump -Fc -U postgres --no-owner --no-acl hooshix_keycloak > "$tmp"
docker exec -i "$db" pg_restore -l < "$tmp" | awk '/TABLE DATA public (user_entity|credential|realm|client)( |$)/ {n++} END{exit n!=4}'
dest="$mount/hub-backups/hub-auth-$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$tmp" | cut -d. -f3).pgdump"
mv -T -- "$tmp" "$dest"
trap - EXIT
printf 'Encrypted-volume backup verified: %s\n' "$(basename "$dest")"
