# راهنمای کد HooshiX

نشانی فعال: <https://hub.hooshix-agent.ir/mcp>

۱. `src/extension.cts` رابط VS Code و فرمان‌های اتصال و قطع را تعریف می‌کند. ارتباط و ورود دستگاه در `src/extension/`.
۲. `src/server/start-hub.ts` سرور را راه می‌اندازد. مسیر MCP در `src/mcp-server.ts` و بررسی اعتبار توکن در `src/mcp-access.ts` است.
۳. `src/server/hub.ts` وضعیت دستگاه را نگه می‌دارد. درخواست‌های ثبت دستگاه، وضعیت، پیام آنلاین‌بودن و قطع اتصال در `src/server/device-routes.ts` هستند. جدول مجوزها: `src/server/tool-policy.ts`. تعریف هر ابزار در `src/server/tools/` است و `register-tools.ts` ابزارهای مجاز را ثبت می‌کند.

ابزار `device_status` وضعیت دستگاه را می‌خواند. ابزار `terminal_shell_command` (خاموش به‌صورت پیش‌فرض) در پوشهٔ فعال و تأییدشده فرمان شل اجرا می‌کند؛ جزئیات در `ops/TERMINAL_FA.md`.

کد اصلی فقط در `src/` است. `out/` خروجی ساخت و نسخهٔ اجرایی مستقل سرویس است، نه جای ویرایش. تست‌ها در `tests/` هستند. بستهٔ افزونهٔ فعلی: `hooshix-0.0.9-pre-release.vsix`.

بعد از خاموشی، روی Quantum از ریشهٔ پروژه اجرا کن: `bash scripts/recovery/recover-hub.sh`. برای بررسی بدون تغییر، `--check-only` اضافه کن. تنظیمات عملیاتی: `ops/README_FA.md`.

ساخت و تست: `npm run build`، `npm run build:extension` و `npm run test:hub`.

به‌روزرسانی هاب: `bash scripts/recovery/deploy-hub-latest.sh --check` نسخهٔ جدید را جدا می‌سازد و روی پورت‌های موقت آزمایش می‌کند؛ `--apply` همان را جایگزین نسخهٔ زنده می‌کند، health را می‌سنجد و در صورت خطا خودکار عقب می‌کشد. پوشهٔ نسخهٔ قبلی با نام `out/host-migration/parallel/.previous-out-*` برای rollback دستی می‌ماند.

برای افزودن ابزار، تعریف و ثبتش را در یک فایل زیر `src/server/tools/` بنویس و آن را به فهرست `register-tools.ts` اضافه کن. راه‌انداز هاب و لایهٔ MCP برای هر ابزار تغییر نمی‌کنند.

کامنت‌های سورس و تست‌ها را انگلیسی بنویس. متن راهنما یا رابط کاربر با این قاعده تغییر نمی‌کند.

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/deploy-hub-latest.sh --check
bash scripts/recovery/deploy-hub-latest.sh --apply && bash scripts/recovery/recover-hub.sh --check-only

(
  set -e
  cd /data/projects/experiments/HooshiX-HUB-MCP
  npm run build:extension
  node scripts/package-native-vsix.ts 0.4.11 \
    "$HOME/.npm/_npx/18b214faff502c2e/node_modules/@vscode/vsce/vsce"
  code --install-extension ./hooshix-0.4.11-linux-x64.vsix --force
  code --list-extensions --show-versions | grep -i hooshix
)

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/recover-hub.sh

- Name: HooshiX Hub
- MCP Server URL: <https://hub.hooshix-agent.ir/mcp>
- Authentication: OAuth
- Client ID: hooshix-chatgpt
- Client Secret: خالی
