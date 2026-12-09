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

## How to update hub server to last version

cd /data/projects/experiments/HooshiX-HUB-MCP && bash scripts/recovery/deploy-hub-latest.sh --check
bash scripts/recovery/deploy-hub-latest.sh --apply && bash scripts/recovery/recover-hub.sh --check-only

## How to create linux x64 extention

(
  set -e
  cd /data/projects/experiments/HooshiX-HUB-MCP
  npm run build:extension
  node scripts/package-native-vsix.ts 0.4.15 \
    "$HOME/.npm/_npx/18b214faff502c2e/node_modules/@vscode/vsce/vsce"
  code --install-extension ./hooshix-0.4.15-linux-x64.vsix --force
  code --list-extensions --show-versions | grep -i hooshix
)

## How to create windows 11 x64 extention

$version = '0.4.16'
$vsce = Join-Path $env:TEMP ('hooshix-vsce-' + [guid]::NewGuid())

npm ci
if ($LASTEXITCODE) { throw 'npm ci failed' }
npm run build:extension
if ($LASTEXITCODE) { throw 'Extension build failed' }
npm run build:native-writer
if ($LASTEXITCODE) { throw 'Native writer build failed' }
npm install --prefix $vsce --no-audit --no-fund @vscode/vsce
if ($LASTEXITCODE) { throw 'vsce install failed' }

node scripts/package-native-vsix.ts $version (Join-Path $vsce 'node_modules/@vscode/vsce/vsce')
if ($LASTEXITCODE) { throw 'VSIX packaging failed' }

## How to create windows 11 x64 extention v2

bash <<'BASH'
set -euo pipefail

cd /data/projects/experiments/HooshiX-HUB-MCP
version=0.4.16
root="$PWD"
dest="$root/hooshix-$version-win32-x64.vsix"
test ! -e "$dest" || { echo "Already exists: $dest"; exit 1; }

build=$(mktemp -d)
trap 'rm -rf -- "$build"' EXIT
mkdir -p "$build/mingw" "$build/tools" "$build/stage"

url=https://github.com/mstorsjo/llvm-mingw/releases/download/20261202/llvm-mingw-20261202-ucrt-ubuntu-22.04-x86_64.tar.xz
curl -fL "$url" -o "$build/mingw.tar.xz"
printf '%s  %s\n' a6e2251b0e80035795726afe6b8f5be7c095826ff28434188ce18c4b82f0802b "$build/mingw.tar.xz" | sha256sum -c
tar -xJf "$build/mingw.tar.xz" -C "$build/mingw" --strip-components=1

rustup target add x86_64-pc-windows-gnullvm
export PATH="$build/mingw/bin:$PATH"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER=x86_64-w64-mingw32-clang
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS='-C target-feature=+crt-static'
export CC_x86_64_pc_windows_gnullvm=x86_64-w64-mingw32-clang
export AR_x86_64_pc_windows_gnullvm=llvm-ar

cargo build --locked --release --target x86_64-pc-windows-gnullvm \
  --manifest-path native/file-writer/Cargo.toml --target-dir "$build/native"
npm ci
npm run build:extension
npm install --prefix "$build/tools" --no-audit --no-fund @vscode/vsce

python3 - "$root" "$build" "$version" <<'PY'
from pathlib import Path
import json
import shutil
import sys

repo, work = map(Path, sys.argv[1:3])
stage = work / "stage"
manifest = json.loads((repo / "package.json").read_text())
manifest["version"] = sys.argv[3]
manifest["description"] = "Connect VS Code to HooshiX Hub and work with files in an approved folder."
(stage / "package.json").write_text(json.dumps(manifest, indent=2))
modules = Path("out/extension")
for name in ["extension.cjs", "connection-config.json", "device-job-config.json"]:
    target = stage / "out" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(repo / "out" / name, target)
(stage / modules / "native").mkdir(parents=True)
for path in (repo / modules).glob("*.cjs"):
    shutil.copy2(path, stage / modules / path.name)
exe = "hooshix-native-file-writer.exe"
shutil.copy2(work / "native/x86_64-pc-windows-gnullvm/release" / exe,
             stage / modules / "native" / exe)
PY

(
  cd "$build/stage"
  node "$build/tools/node_modules/@vscode/vsce/vsce" package \
    --target win32-x64 --no-dependencies --allow-missing-repository \
    --skip-license --out "$dest"
)
sha256sum "$dest"
BASH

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
