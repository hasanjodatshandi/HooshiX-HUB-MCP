# ساخت افزونه HooshiX ۰٫۶٫۴

این نسخه کارهای فاز پنج (صف ماندگار، وضعیت و گزارش، بیلد و تست و لغو) و آزمون‌های فاز شش را یک‌جا نگه می‌دارد. بسته‌های Linux x64 و Windows x64 از یک کامیت ساخته می‌شوند و شناسهٔ کامیت در فایل release-source.json داخل هر بسته ثبت می‌شود.

- لینوکس: بیلد و تست Node.js در مسیر ایزولهٔ موجود اجرا می‌شود.
- ویندوز: پس از تأیید پوشه و بیلد در VS Code، npm build/test مستقیماً در پوشهٔ پروژه و با حساب عادی اجرا می‌شود؛ Windows Sandbox لازم نیست. فقط اسکریپت‌های پروژه‌ای را تأیید کنید که به آن اعتماد دارید. اگر package.json تغییر کند، مجوز دوباره لازم است.
- اجرای موفق پروژهٔ نمونه از MCP با VS Code بسته روی هر دو سیستم تأیید شده است. لغو زندهٔ Runner روی لینوکس آزموده شد؛ لغو در بستهٔ ویندوز هنوز تست زنده نشده است.

## بازسازی فایل‌ها

از ریشهٔ یک checkout تمیز، وابستگی‌های قفل‌شده را با npm ci آماده کنید. فایل‌نویس بومی را برای هر دو هدف از native/file-writer/Cargo.toml بسازید (Cargo با --release و --locked، هدف ویندوز روی Quantum: x86_64-pc-windows-gnu). روی ویندوز از ابزار Rust بومی می‌شود استفاده کرد. خروجی‌ها را با نام‌های اصلی زیر در out/release-064/native بگذارید:

- hooshix-native-file-writer
- hooshix-native-file-writer.exe
- hooshix-runner-launcher.exe
- hooshix-host-node-build.exe

برای دو فایل آخر، روی لینوکس می‌شود از Go بدون CGO استفاده کرد:

~~~bash
mkdir -p out/release-064/native
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags=-H=windowsgui \
  -o out/release-064/native/hooshix-runner-launcher.exe native/windows-runner-launcher/main_windows.go
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags=-H=windowsgui \
  -o out/release-064/native/hooshix-host-node-build.exe native/windows-runner-node-build/main_windows.go
~~~

سپس بسته‌ساز را اجرا کنید. دو بستهٔ پین‌شدهٔ ۰٫۶٫۳ فقط منبع Node، npm، TypeScript و تنظیمات عمومی اتصال‌اند. هیچ کد کامپایل‌شدهٔ افزونه از آن‌ها کپی نمی‌شود:

~~~bash
python3 scripts/package-release-pair.py \
  --linux-seed hooshix-0.6.3-linux-x64.vsix \
  --windows-seed hooshix-0.6.3-win32-x64.vsix \
  --native out/release-064/native \
  --vsce /path/to/vsce \
  --out out/release-064
~~~

این دستور چیزی در Marketplace یا VPS منتشر نمی‌کند و افزونه را نصب نمی‌کند.
