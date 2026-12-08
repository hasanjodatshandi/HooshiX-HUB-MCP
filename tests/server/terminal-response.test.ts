import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";

import terminalModule from "../../out/extension/terminal.cjs";

const handler =
  (terminalModule as any).terminalShellCommandDeviceJob ??
  (terminalModule as any).default ??
  terminalModule;
const outputLimit = (terminalModule as any)
  .TERMINAL_MAX_OUTPUT_BYTES as number;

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
    operation: { input: { cmd: "echo hello-from-test" } },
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

test("رمز sudo فقط به ترمینال محلی فرستاده و از نتیجه حذف می‌شود", async () => {
  const sent: string[] = [];
  let promptMarker = "";
  const terminal = {
    sendText(text: string) {
      sent.push(text);
    },
  };
  const integration = {
    executeCommand(executable: string, args: string[]) {
      assert.equal(
        executable,
        process.platform === "win32"
          ? process.env.ComSpec || "cmd.exe"
          : "/bin/sh",
      );
      const script = args.at(-1)!;
      const marker = /__HOOSHIX_SUDO_PASSWORD_REQUIRED__/.exec(script);
      assert.ok(marker);
      promptMarker = marker[0];
      assert.equal(
        script,
        "export SUDO_PROMPT='" +
          promptMarker +
          "'; sudo echo hello-from-test",
      );
      return {
        async *read() {
          yield promptMarker;
          yield "local-test-password\\nhello-from-test\\n";
        },
        exitCode: Promise.resolve(0),
      };
    },
  };
  const requestPassword = async () => "local-test-password";

  const result = await (terminalModule as any).executeSudoCommand(
    "sudo echo hello-from-test",
    terminal,
    integration,
    requestPassword,
    500,
  );

  assert.deepEqual(sent, ["local-test-password"]);
  assert.deepEqual(result, {
    stdout: "[redacted]\\nhello-from-test\\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  });
  assert.equal(JSON.stringify(result).includes("local-test-password"), false);
});

test("لغو ورود رمز، اجرای sudo را با Ctrl+C متوقف می‌کند", async () => {
  const sent: string[] = [];
  let promptMarker = "";
  const terminal = { sendText: (text: string) => sent.push(text) };
  const integration = {
    executeCommand(_executable: string, args: string[]) {
      promptMarker = /__HOOSHIX_SUDO_PASSWORD_REQUIRED__/.exec(
        args.at(-1)!,
      )![0];
      return {
        async *read() {
          yield promptMarker;
        },
        exitCode: Promise.resolve(130),
      };
    },
  };

  const result = await (terminalModule as any).executeSudoCommand(
    "sudo echo hello-from-test",
    terminal,
    integration,
    async () => undefined,
    500,
  );

  assert.deepEqual(result, { error: "sudo_cancelled" });
  assert.deepEqual(sent, ["\u0003"]);
});

test("هر فرمان sudo با متن خودش اجرا می‌شود، نه یک فرمان نمونه", async () => {
  let script = "";
  const integration = {
    executeCommand(_executable: string, args: string[]) {
      script = args.at(-1)!;
      return {
        async *read() {},
        exitCode: Promise.resolve(0),
      };
    },
  };
  const result = await (terminalModule as any).executeSudoCommand(
    "sudo systemctl restart nginx",
    { sendText() {} },
    integration,
    async () => "fixture-password",
    500,
  );
  assert.equal(
    script,
    "export SUDO_PROMPT='__HOOSHIX_SUDO_PASSWORD_REQUIRED__'; sudo systemctl restart nginx",
  );
  assert.equal("error" in result, false);
});

test("run() هر فرمان sudo را بدون تغییر به مسیر تأییدشده می‌فرستد", async () => {
  const commands: string[] = [];
  const out = await handler.run(
    { id: "job-sudo", operation: { input: { cmd: "sudo id" } } },
    {
      ...makeContext(),
      runSudoCommand: async (command: string) => {
        commands.push(command);
        return {
          stdout: "uid=0(root)\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    },
  );
  assert.ok(out);
  assert.deepEqual(commands, ["sudo id"]);
  assert.deepEqual(out.result, {
    stdout: "uid=0(root)\n",
    stderr: "",
    exitCode: 0,
    timedOut: false,
  });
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
  const outputSize = outputLimit + 1;
  const cmd =
    process.platform === "win32"
      ? `powershell -Command "\\"x\\" * ${outputSize}"`
      : `python3 -c "print('x' * ${outputSize})"`;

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
