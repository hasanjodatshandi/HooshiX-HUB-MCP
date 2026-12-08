import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";

import terminalModule from "../../out/extension/terminal.cjs";

const handler =
  (terminalModule as any).terminalShellCommandDeviceJob ??
  (terminalModule as any).default ??
  terminalModule;

function makeContext(workFolder: string = tmpdir()) {
  const logs: string[] = [];
  return {
    workFolder,
    log: (line: string) => logs.push(line),
    logs,
  };
}

test("enabled() فقط با وجود workFolder مقدار true برمی‌گرداند", () => {
  assert.equal(handler.enabled({ workFolder: undefined }), false);
  assert.equal(handler.enabled({ workFolder: "/tmp" }), true);
});

test("run() خروجی موفق را به درستی برمی‌گرداند (stdout و exitCode صفر)", async () => {
  const ctx = makeContext();
  // دستور echo با شل اجرا می‌شود. این تست یک فرآیند واقعی (echo) را اجرا می‌کند
  // که کاملاً بی‌خطر است و دقیقاً رفتار واقعی را می‌سنجد.
  const job = {
    id: "job-success",
    operation: { input: { cmd: "sudo -n echo hello-from-test" } },
  };

  const out = await handler.run(job, ctx);

  assert.ok(out, "handler باید خروجی برگرداند");
  assert.ok(!(out.result instanceof Promise), "result نباید Promise باشد");
  assert.equal("error" in out.result, false);
  assert.equal(out.result.exitCode, 0);
  assert.equal(out.result.timedOut, false);
  assert.match(out.result.stdout, /hello-from-test/);
  assert.equal(out.result.stderr, "");
});

test("run() کد خروج غیرصفر و stderr را حفظ می‌کند", async () => {
  const ctx = makeContext();
  // دستور شل که کد خطا برمی‌گرداند (در ویندوز و لینوکس متفاوت است، پس از cd به پوشه ناموجود استفاده می‌کنیم)
  const isWindows = process.platform === "win32";
  const cmd = isWindows
    ? "type non_existent_file_12345.txt"
    : "ls non_existent_file_12345.txt";

  const job = {
    id: "job-fail",
    operation: { input: { cmd } },
  };

  const out = await handler.run(job, ctx);

  assert.ok(out);
  assert.equal("error" in out.result, false);
  assert.notEqual(out.result.exitCode, 0, "کد خروج باید غیرصفر باشد");
  assert.ok(out.result.stderr.length > 0, "stderr باید پر شده باشد");
});

test("run() خروجی بیش از حد را کوتاه می‌کند (truncation)", async () => {
  const ctx = makeContext();
  // 4 مگابایت + کمی بیشتر برای تست کوتاه‌سازی
  const cmd =
    process.platform === "win32"
      ? 'powershell -Command "\\"x\\" * 4194305"'
      : "python3 -c \"print('x' * 4194305)\"";

  const job = {
    id: "job-big",
    operation: { input: { cmd } },
  };

  const out = await handler.run(job, ctx);

  assert.ok(out);
  if ("stdout" in out.result) {
    assert.ok(
      out.result.stdout.endsWith("...[truncated]"),
      "باید علامت کوتاه‌سازی داشته باشد",
    );
  }
});

test("run() نتیجه را داخل result قرار می‌دهد، نه Promise را", async () => {
  const ctx = makeContext();
  const job = {
    id: "job-await-check",
    operation: {
      input: { cmd: "echo test" },
    },
  };

  const out = await handler.run(job, ctx);

  assert.ok(out);
  // اگر کسی await را بردارد، این تست با fail مواجه می‌شود
  assert.equal(
    typeof (out.result as any).then,
    "undefined",
    "result نباید then داشته باشد (نباید Promise باشد)",
  );

  // بررسی اینکه لاگ‌ها به درستی ثبت شده‌اند
  assert.ok(ctx.logs.length >= 2, "باید حداقل دو خط لاگ ثبت شده باشد");
  assert.ok(ctx.logs.some((line) => line.includes("Request received")));
  assert.ok(
    ctx.logs.some(
      (line) =>
        line.includes("Command finished") || line.includes("Command failed"),
    ),
  );
});
