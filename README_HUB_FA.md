# راهنمای کد HooshiX

نشانی فعال: <https://hub.hooshix-agent.ir/mcp>

۱. `src/extension.cts` رابط VS Code و فرمان‌های اتصال و قطع را تعریف می‌کند. ارتباط و ورود دستگاه در `src/extension/`.
۲. `src/server/start-hub.ts` سرور را راه می‌اندازد. مسیر MCP در `src/mcp-server.ts` و بررسی اعتبار توکن در `src/mcp-access.ts` است.
۳. `src/server/hub.ts` وضعیت دستگاه را نگه می‌دارد. درخواست‌های ثبت دستگاه، وضعیت، پیام آنلاین‌بودن و قطع اتصال در `src/server/device-routes.ts` هستند. جدول مجوزها: `src/server/tool-policy.ts`. تعریف هر ابزار در `src/server/tools/` است و `register-tools.ts` ابزارهای مجاز را ثبت می‌کند.

ابزار `device_status` وضعیت دستگاه را می‌خواند. ابزار `terminal` هر فرمان شل را روی لینوکس، مک یا ویندوز اجرا می‌کند و برای sudo رمز را در VS Code می‌پرسد؛ جزئیات در `ops/TERMINAL_FA.md`.

کد اصلی فقط در `src/` است. `out/` خروجی ساخت و نسخهٔ اجرایی مستقل سرویس است، نه جای ویرایش. تست‌ها در `tests/` هستند. بستهٔ افزونهٔ فعلی: `hooshix-0.0.9-pre-release.vsix`.

بعد از خاموشی، روی Quantum از ریشهٔ پروژه اجرا کن: `bash scripts/recovery/recover-hub.sh`. برای بررسی بدون تغییر، `--check-only` اضافه کن. تنظیمات عملیاتی: `ops/README_FA.md`.

ساخت و تست: `npm run build`، `npm run build:extension` و `npm run test:hub`.

ذخیره‌سازی پروژه‌ها، صف دستگاه و Runner با Entityهای MikroORM انجام می‌شود. مخزن‌های داده در پوشه‌های `infrastructure` هاب و `src/extension/runner/` هستند. برای خواندن‌های ترکیبی از Query Builder تایپ‌شدهٔ Kysely که از MikroORM گرفته می‌شود استفاده می‌کنیم. تنظیمات SQLite و مهاجرت نسخه‌های قدیمی داخل آداپتورهای ذخیره‌سازی‌اند.

به‌روزرسانی هاب: `bash scripts/recovery/deploy-hub-latest.sh --check` نسخهٔ جدید را جدا می‌سازد و روی پورت‌های موقت آزمایش می‌کند؛ `--apply` همان را جایگزین نسخهٔ زنده می‌کند، health را می‌سنجد و در صورت خطا خودکار عقب می‌کشد. پوشهٔ نسخهٔ قبلی با نام `out/host-migration/parallel/.previous-out-*` برای rollback دستی می‌ماند.

برای افزودن ابزار، تعریف و ثبتش را در یک فایل زیر `src/server/tools/` بنویس و آن را به فهرست `register-tools.ts` اضافه کن. راه‌انداز هاب و لایهٔ MCP برای هر ابزار تغییر نمی‌کنند.

کامنت‌های سورس و تست‌ها را انگلیسی بنویس. متن راهنما یا رابط کاربر با این قاعده تغییر نمی‌کند.

## How to update hub server to last version

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/deploy-hub-latest.sh --check
bash scripts/recovery/deploy-hub-latest.sh --apply && bash scripts/recovery/recover-hub.sh --check-only

## How to create linux x64 extention

cd /data/projects/experiments/HooshiX-HUB-MCP &&
npm run build:extension &&
python3 scripts/stage-runner-runtime.py linux-x64 &&
node scripts/package-native-vsix.ts 0.5.1 \
  "$HOME/.npm/_npx/18b214faff502c2e/node_modules/@vscode/vsce/vsce" linux-x64 &&
unzip -tq hooshix-0.5.1-linux-x64.vsix

## How to create windows 11 x64 extention

(
  set -e
  cd /data/projects/experiments/HooshiX-HUB-MCP
  repo="$PWD"
  vsce="$HOME/.npm/_npx/18b214faff502c2e/node_modules/@vscode/vsce/vsce"
  version=0.5.1

  npm run build:extension
  node scripts/build-windows-runner-launcher.ts x64
  test -s out/extension/native/hooshix-native-file-writer.exe || {
    echo 'Windows native file writer is missing.' >&2
    exit 1
  }

  stage=$(mktemp -d "$repo/out/vsix-win.XXXXXX")
  mkdir -p "$stage/out/extension/native"
  cp package.json "$stage/"
  cp out/connection-config.json out/device-job-config.json out/extension.cjs "$stage/out/"
  find out/extension out/shared -type f -name '*.cjs' \
    -not -path '*/runtime/*' -not -path '*/windows-build-v1/*' -not -path '*/node_modules/*' \
    -exec cp --parents -t "$stage" -- {} +
  cp -a --parents out/extension/runner/node_modules "$stage/"
  cp out/extension/native/hooshix-native-file-writer.exe \
     out/extension/native/hooshix-runner-launcher.exe "$stage/out/extension/native/"

  cd "$stage"
  python3 "$repo/scripts/stage-runner-runtime.py" win32-x64
  node "$repo/scripts/package-native-vsix.ts" "$version" "$vsce" win32-x64
  unzip -tq "hooshix-$version-win32-x64.vsix"
  printf '\nVSIX: %s/hooshix-%s-win32-x64.vsix\n' "$stage" "$version"
)

## How to recover hub to previous version

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/recover-hub.sh

## Chatgpt mcp information

- Name: HooshiX Hub
- MCP Server URL: <https://hub.hooshix-agent.ir/mcp>
- Authentication: OAuth
- Client ID: hooshix-chatgpt
- Client Secret: خالی

## Open LUKS after sstem restart

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/recover-hub.sh

## push commit

cd /data/projects/experiments/HooshiX-HUB-MCP
git status --short
git switch main
git fetch <https://github.com/hasanjodatshandi/HooshiX-Hub.git> main
git merge --ff-only FETCH_HEAD
git switch -c fix/your-change-name

git status --short
git diff
git add -A
git commit -m "Describe your change"
git push <https://github.com/hasanjodatshandi/HooshiX-Hub.git> HEAD
