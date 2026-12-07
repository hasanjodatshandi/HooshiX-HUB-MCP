#!/bin/bash
# Unlock the existing encrypted volume without formatting or moving it.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# -eq 0 && $EUID -ne 0 && -t 0 && -t 2 ]] || die 'مستقیم در ترمینال Quantum و با حساب عادی اجرا کن.'
[[ "$(hostname -s)" == Quantum ]] || die 'این فرمان فقط برای Quantum است.'
base="$HOME/.local/share/hooshix-pilot-volume"
image="$base/pilot-only.luks"
point="$base/mount"
name='hooshix-pilot-private-db'
map="/dev/mapper/$name"
[[ -d "$base" && ! -L "$base" && "$(stat -c '%a:%u' "$base")" == "700:$EUID" ]] || die 'پوشهٔ پایلوت معتبر نیست.'
[[ -f "$image" && ! -L "$image" && "$(stat -c '%a:%u:%h:%s' "$image")" == "600:$EUID:1:1073741824" ]] || die 'فایل رمزگذاری‌شدهٔ مورد انتظار معتبر نیست.'
[[ -d "$point" && ! -L "$point" && "$(stat -c '%a:%u' "$point")" == "700:$EUID" ]] || die 'محل اتصال خصوصی معتبر نیست.'
cryptsetup isLuks --type luks2 "$image" || die 'فایل LUKS2 معتبر نیست.'
exec 9>"$base/.prepare.lock"
flock -n 9 || die 'عملیات دیگری روی فضای پایلوت در حال اجراست.'
[[ ! -e "$map" && ! -L "$map" ]] && ! mountpoint -q "$point" || die 'فضا از قبل باز یا متصل است؛ تغییری ندادم.'
[[ -z "$(find "$point" -mindepth 1 -maxdepth 1 -print -quit)" ]] || die 'محل اتصال خالی نیست.'
sudo -v
loops=$(sudo losetup -j "$image")
[[ -z "$loops" ]] || die 'فایل از قبل به یک دستگاه متصل است.'
opened=0
mounted=0
ready=0
cleanup() {
    result=$?
    trap - EXIT
    if [[ "$ready" == 0 ]]; then
        if [[ "$mounted" == 1 ]]; then sudo umount -- "$point" || result=1; fi
        if [[ "$opened" == 1 ]]; then sudo cryptsetup close "$name" || result=1; fi
    fi
    exit "$result"
}
trap cleanup EXIT
sudo cryptsetup open --type luks "$image" "$name"
opened=1
loop=$(sudo cryptsetup status "$name" | awk '$1=="device:" {print $2}')
[[ "$loop" =~ ^/dev/loop[0-9]+$ && -b "$map" ]] || die 'نگاشت اختصاصی درست نیست.'
[[ "$(sudo losetup --noheadings --output BACK-FILE "$loop")" == "$image" ]] || die 'نگاشت از فایل مورد انتظار ساخته نشده.'
[[ "$(lsblk --nodeps --noheadings --output TYPE "$map" | tr -d '[:space:]')" == crypt ]] || die 'نگاشت رمزگذاری‌شده نیست.'
sudo mount -o nodev,nosuid -- "$map" "$point"
mounted=1
[[ "$(findmnt -rn --mountpoint "$point" -o FSTYPE)" == ext4 && "$(stat -c '%a:%u' "$point")" == "700:$EUID" ]] || die 'فضای متصل خصوصی یا از نوع ext4 نیست.'
ready=1
printf '%s\n' 'فضای رمزگذاری‌شدهٔ پایلوت باز و متصل شد؛ هنوز هیچ دیتایی منتقل نشد.'
