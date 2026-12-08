# تنظیمات هاب فعلی

- `hub-runtime.json`: دامنه، شناسه‌های ورود و پورت‌ها.
- `Caddyfile.hub`: مرجع تنظیم دامنه. تنظیم سراسری Caddy بیرون از پروژه است.
- `Caddyfile.issuer-loopback`: اتصال محلی به سرویس ورود.
- `unlock-encrypted-volume.sh`: بازکردن محفظهٔ موجود؛ نام قدیمی محفظه عمداً ثابت است.

بازیابی: `bash scripts/recovery/recover-hub.sh`. بررسی بدون تغییر: همین فرمان با `--check-only`.
به‌روزرسانی: `bash scripts/recovery/deploy-hub-latest.sh --check` و سپس `--apply`. نسخهٔ قبلی در `out/host-migration/parallel/.previous-out-*` می‌ماند.
پشتیبان دیتابیس ورود روی فضای رمزگذاری‌شده: `bash scripts/recovery/backup-hub.sh`. پشتیبان محلی جای نسخهٔ رمزگذاری‌شدهٔ خارج از دستگاه را نمی‌گیرد.

## پوشهٔ اختصاصی پروژه

- راه‌انداز هاب این قابلیت را با `HOOSHIX_ENABLE_PROJECT_WORKSPACES=1` فعال می‌کند. در حالت فعال، ابزارهای عمومی فایل و ترمینال در MCP ارائه نمی‌شوند؛ ساخت فایل با `project_write_file` محدود به پوشهٔ تأییدشدهٔ پروژه است.
- در Caddy فعال، مسیر دقیق `POST /project-folders/bind` را به همان مقصد دستگاه (`127.0.0.1:45894`) بفرستید. مسیرهای `POST /jobs/next` و `POST /jobs/result` نیز برای اجرای کار لازم‌اند. فایل سراسری Caddy را با نسخهٔ داخل ریپو جایگزین نکنید؛ فقط مسیر لازم را در تنظیم فعال اضافه کنید.
- در Keycloak مجوز تازه لازم نیست. توکن کلاینت ChatGPT باید مجوزهای موجود `mcp:projects:read` و `mcp:files:write` را داشته باشد. اتصال پوشه از افزونه با کلید دستگاه انجام می‌شود.
- قبل از اعمال انتشار، `deploy-hub-latest.sh --check` را اجرا کنید. پیام `PROJECT_BINDING_PROXY_PENDING` یعنی Caddy فعال هنوز مسیر اتصال پوشه را به هاب نمی‌رساند
