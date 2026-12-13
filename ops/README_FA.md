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

- `HOOSHIX_SKIP_PROJECT_FILE_CONFIRMATION` در راه‌انداز هاب به‌طور پیش‌فرض `0` است. مقدار صریح `1` فقط پنجرهٔ تأیید ایجاد، ویرایش و حذف دائمی فایل پروژه را حذف می‌کند. مجوزهای OAuth و انتخاب و اعتبار پوشهٔ Execute همچنان لازم‌اند. خواندن و فهرست همواره بدون پنجرهٔ تأیید باقی می‌مانند. تغییر نیاز به به‌روزرسانی هاب و افزونه دارد.

## تمدید اتصال ChatGPT پس از پایان نشست مرورگر

- برای کلاینت `hooshix-chatgpt` در Keycloak، مجوز `offline_access` باید اختیاری باشد. نقش متناظر باید در محدودهٔ کلاینت و در نقش‌های مؤثر حساب موجود باشد. تا پیش از بررسی این موارد، گزینهٔ هاب را خاموش بگذارید. تغییر زمان نشست عمومی یا افزایش عمر access token لازم نیست.
- برای اعلام این قابلیت در هاب، متغیر محیطی `HOOSHIX_MCP_OFFLINE_ACCESS=1` را به سرویس هاب بدهید و هاب را راه‌اندازی مجدد کنید. پیش‌فرض خاموش است. در حالت فعال، اگر ارائه‌دهنده پشتیبانی از `offline_access` یا `refresh_token` را اعلام نکند، مسیرهای کشف صادرکننده پاسخ ۵۰۳ می‌دهند.
- در هر سه مسیر زیر، فهرست `scopes_supported` را بررسی کنید. باید `offline_access` در کنار مجوزهای قبلی آمده باشد.
  - `/.well-known/oauth-protected-resource/mcp`
  - `/.well-known/oauth-authorization-server/realms/hooshix-hub`
  - `/realms/hooshix-hub/.well-known/openid-configuration`
- در ChatGPT مجوز اتصال را دوباره بدهید. اگر اتصال قدیمی از اطلاعات ذخیره‌شده استفاده می‌کند، طبق [راهنمای OpenAI](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) اتصال تازه‌ای با همان Client ID بسازید و آدرس بازگشت آن را در Keycloak بررسی کنید. تا تأیید اتصال تازه، اتصال قبلی را نگه دارید.
- ثبت نشست تازه برای کلاینت را در بخش Offline Access در Keycloak بررسی کنید. پس از یک دورهٔ بی‌کاری طولانی‌تر از SSO Session Idle، ابزار خواندنی `device_status` را دوباره فراخوانی کنید. برای بررسی خطا تنها به زمان و نوع رویداد نیاز است. توکن را ثبت نکنید.
- مجوز آفلاین می‌تواند بعد از خروج مرورگر هم معتبر بماند. زمان بی‌کاری را Offline Session Idle تعیین می‌کند. خاموش کردن گزینهٔ هاب فقط اعلام قابلیت را متوقف می‌کند. برای لغو مجوزهای صادرشده، از بخش Consents حساب در [Keycloak](https://www.keycloak.org/docs/latest/server_admin/index.html#_offline-access) استفاده کنید.
