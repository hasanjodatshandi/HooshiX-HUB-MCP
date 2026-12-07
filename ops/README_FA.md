# تنظیمات هاب فعلی

- `hub-runtime.json`: دامنه، شناسه‌های ورود و پورت‌ها.
- `Caddyfile.hub`: مرجع تنظیم دامنه. تنظیم سراسری Caddy بیرون از پروژه است.
- `Caddyfile.issuer-loopback`: اتصال محلی به سرویس ورود.
- `unlock-encrypted-volume.sh`: بازکردن محفظهٔ موجود؛ نام قدیمی محفظه عمداً ثابت است.

بازیابی: `bash scripts/recovery/recover-hub.sh`. بررسی بدون تغییر: همین فرمان با `--check-only`.
پشتیبان دیتابیس ورود روی فضای رمزگذاری‌شده: `bash scripts/recovery/backup-hub.sh`. پشتیبان محلی جای نسخهٔ رمزگذاری‌شدهٔ خارج از دستگاه را نمی‌گیرد.
