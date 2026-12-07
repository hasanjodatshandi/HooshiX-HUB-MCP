#!/usr/bin/env bash
# Deny an account and its existing device key without a hub restart.
set -Eeuo pipefail
umask 077
[[ $# == 1 && $1 =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || { echo 'Usage: revoke-hub-account.sh <Keycloak user ID>' >&2; exit 2; }
state="$HOME/.local/share/hooshix-pilot-volume/mount/hub-auth-next"
list="$state/revoked-accounts"
[[ -d $state && ! -L $state && $(stat -c '%a:%u' "$state") == "700:$EUID" ]]
[[ -f $list && ! -L $list && $(stat -c '%a:%u:%h' "$list") == "600:$EUID:1" ]] || { echo 'The live revocation list is not configured.' >&2; exit 1; }
exec 9>"$state/.revoked-accounts.lock"
flock -x 9
python3 - "$list" "$1" <<'PYTHON'
import os,re,sys,tempfile
from pathlib import Path
p=Path(sys.argv[1])
ids=set(p.read_text().split())
pattern=r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
assert all(re.fullmatch(pattern,id) for id in ids)
ids.add(sys.argv[2])
text="\n".join(sorted(ids))+"\n"
assert len(text.encode()) <= 1024*1024
with tempfile.NamedTemporaryFile(dir=p.parent,prefix=".revoked-",mode="w",delete=False) as f:
 temp=f.name;f.write(text);f.flush();os.fsync(f.fileno())
try:
 os.replace(temp,p)
finally:
 if os.path.exists(temp): os.unlink(temp)
PYTHON
echo 'ACCOUNT_ACCESS_REVOKED'
