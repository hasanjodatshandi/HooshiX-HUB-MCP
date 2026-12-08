# تنظیمات هاب فعلی

- `hub-runtime.json`: دامنه، شناسه‌های ورود و پورت‌ها.
- `Caddyfile.hub`: مرجع تنظیم دامنه. تنظیم سراسری Caddy بیرون از پروژه است.
- `Caddyfile.issuer-loopback`: اتصال محلی به سرویس ورود.
- `unlock-encrypted-volume.sh`: بازکردن محفظهٔ موجود؛ نام قدیمی محفظه عمداً ثابت است.

بازیابی: `bash scripts/recovery/recover-hub.sh`. بررسی بدون تغییر: همین فرمان با `--check-only`.
به‌روزرسانی: `bash scripts/recovery/deploy-hub-latest.sh --check` و سپس `--apply`. نسخهٔ قبلی در `out/host-migration/parallel/.previous-out-*` می‌ماند.
پشتیبان دیتابیس ورود روی فضای رمزگذاری‌شده: `bash scripts/recovery/backup-hub.sh`. پشتیبان محلی جای نسخهٔ رمزگذاری‌شدهٔ خارج از دستگاه را نمی‌گیرد.
