import assert from "node:assert/strict";
import test from "node:test";
import windows from "../../out/extension/background-runner-windows-task.cjs";

test("the Windows task schedules only the bundled runner for the current unprivileged user", () => {
  const sid = "S-1-5-21-1846-1931-1630-1000";
  const config = windows.windowsRunnerTask(
    sid,
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\Hasan & Home\\HooshiX",
  );
  assert.equal(config.name, "HooshiX.BackgroundRunner." + sid);
  assert.match(config.definition, /<LogonTrigger>/);
  assert.match(
    config.definition,
    /<RestartOnFailure><Interval>PT1M<\/Interval><Count>3<\/Count><\/RestartOnFailure>/,
  );
  assert.equal(
    config.definition.match(new RegExp("<UserId>" + sid + "</UserId>", "g"))
      ?.length,
    2,
  );
  assert.match(config.definition, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(config.definition, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(config.definition, /<Settings><Enabled>false<\/Enabled>/);
  assert.match(
    config.definition,
    /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/,
  );
  assert.match(
    config.definition,
    /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/,
  );
  assert.ok(
    config.definition.includes(
      "<Command>C:\\Users\\Hasan &amp; Home\\HooshiX\\hooshix-runner-launcher.exe</Command>",
    ),
  );
  assert.ok(
    config.definition.includes(
      "<Arguments>&quot;C:\\Program Files\\nodejs\\node.exe&quot;</Arguments>",
    ),
  );
});

test("reject malformed identities, relative paths, other executables and argument injection", () => {
  const sid = "S-1-5-21-1846-1931-1630-1000";
  const n = "C:\\Node\\node.exe";
  const target = "C:\\Users\\Hasan\\HooshiX";
  for (const bad of [
    () => windows.windowsRunnerTask(sid + "</UserId>", n, target),
    () => windows.windowsRunnerTask(sid, "node.exe", target),
    () => windows.windowsRunnerTask(sid, "C:\\Windows\\cmd.exe", target),
    () => windows.windowsRunnerTask(sid, n, target + '" --unexpected'),
    () => windows.windowsRunnerTask(sid, n, "C:\\Users\\Hasan\\..\\HooshiX"),
  ])
    assert.throws(bad);
});

test("the exported task can put the restart count before the interval", async () => {
  const { windowsRunnerHasRestartPolicy } = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const definition = windows.windowsRunnerTask(
    "S-1-5-21-1846-1931-1630-1000",
    "C:\\Node\\node.exe",
    "C:\\Users\\Hasan\\HooshiX",
  ).definition;
  const exported = definition.replace(
    "<Interval>PT1M</Interval><Count>3</Count>",
    "<Count>3</Count>\r\n      <Interval>PT1M</Interval>",
  );
  assert.equal(windowsRunnerHasRestartPolicy(definition), true);
  assert.equal(windowsRunnerHasRestartPolicy(exported), true);
  assert.equal(
    windowsRunnerHasRestartPolicy(exported.replace("<Count>3</Count>", "")),
    false,
  );
  assert.equal(
    windowsRunnerHasRestartPolicy(exported.replace("PT1M", "PT10M")),
    false,
  );
});

test("Windows task ownership accepts UTF-16LE scheduler XML without relaxing the identity checks", async () => {
  const win = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const sid = "S-1-5-21-1846-1931-1630-1000";
  const task = windows.windowsRunnerTask(
    sid,
    "C:\\Node\\node.exe",
    "C:\\Users\\Hasan\\HooshiX",
  );
  for (const sample of [
    Buffer.from("\uFEFF" + task.definition, "utf16le"),
    Buffer.from(task.definition, "utf16le"),
    Buffer.from(task.definition, "utf8"),
  ]) {
    assert.equal(
      win.windowsRunnerTaskMismatch(
        win.decodeWindowsTaskXml(sample),
        task,
        sid,
      ),
      undefined,
    );
  }
  assert.equal(
    win.windowsRunnerTaskMismatch(
      task.definition.replace(
        sid + "</UserId><LogonType>",
        "S-1-5-20</UserId><LogonType>",
      ),
      task,
      sid,
    ),
    "principal",
  );
  assert.equal(
    win.windowsRunnerTaskMismatch(
      task.definition.replace("LeastPrivilege", "HighestAvailable"),
      task,
      sid,
    ),
    "run-level",
  );
});

test("a missing or normalized XML RunLevel only passes if the registered task is confirmed limited", async () => {
  const win = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const sid = "S-1-5-21-1846-1931-1630-1000";
  const task = windows.windowsRunnerTask(
    sid,
    "C:\\Node\\node.exe",
    "C:\\Users\\Hasan\\HooshiX",
  );
  for (const exported of [
    task.definition.replace("<RunLevel>LeastPrivilege</RunLevel>", ""),
    task.definition.replace("LeastPrivilege", "Limited"),
  ]) {
    assert.equal(
      win.windowsRunnerTaskMismatch(exported, task, sid),
      "run-level",
    );
    assert.equal(
      win.windowsRunnerTaskMismatch(exported, task, sid, 0),
      undefined,
    );
    assert.equal(
      win.windowsRunnerTaskMismatch(exported, task, sid, 1),
      "run-level",
    );
  }
  assert.equal(
    win.windowsRunnerTaskMismatch(
      task.definition.replace("LeastPrivilege", "HighestAvailable"),
      task,
      sid,
      0,
    ),
    "run-level",
  );
});

test("an existing console action never matches a newly scheduled GUI action", async () => {
  const win = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const sid = "S-1-5-21-1846-1931-1630-1000";
  const args = [
    sid,
    "C:\\Node\\node.exe",
    "C:\\Users\\Hasan\\HooshiX",
  ] as const;
  const legacy = windows.windowsRunnerTask(...args, true);
  const modern = windows.windowsRunnerTask(...args);
  assert.match(legacy.command, /node\.exe$/i);
  assert.match(modern.command, /hooshix-runner-launcher\.exe$/i);
  assert.equal(
    win.windowsRunnerTaskMismatch(legacy.definition, legacy, sid),
    undefined,
  );
  assert.equal(
    win.windowsRunnerTaskMismatch(legacy.definition, modern, sid),
    "executable",
  );
});

test("a partial Windows Runner installation restores evidence only after verifying the stopped owned task", async () => {
  const { reconcileMissingWindowsRunnerState } = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const calls: string[] = [];
  const result = await reconcileMissingWindowsRunnerState({
    status: async () => {
      calls.push("status");
      return { enabled: false, state: 1 };
    },
    verifyTask: async () => {
      calls.push("owned");
    },
    hasHeartbeat: async () => {
      calls.push("heartbeat");
      return false;
    },
    verifyLauncher: async () => {
      calls.push("launcher");
    },
    saveState: async () => {
      calls.push("save");
    },
  });
  assert.equal(result, true);
  assert.deepEqual(calls, [
    "status",
    "owned",
    "heartbeat",
    "launcher",
    "owned",
    "status",
    "heartbeat",
    "save",
  ]);
});

test("a clean installation leaves missing evidence untouched", async () => {
  const { reconcileMissingWindowsRunnerState } = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const unexpected = async () => {
    assert.fail("no task to reconcile");
  };
  assert.equal(
    await reconcileMissingWindowsRunnerState({
      status: async () => undefined,
      verifyTask: unexpected,
      hasHeartbeat: unexpected,
      verifyLauncher: unexpected,
      saveState: unexpected,
    }),
    false,
  );
});

test("partial recovery refuses foreign, active, changing or invalid Runner tasks", async () => {
  const { reconcileMissingWindowsRunnerState } = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const stopped = { enabled: false, state: 1 };
  const enabled = { enabled: true, state: 3 };
  const fail = async () => {
    throw new Error("validation_failed");
  };
  const defaults = {
    status: async () => stopped,
    verifyTask: async () => {},
    hasHeartbeat: async () => false,
    verifyLauncher: async () => {},
    saveState: async () => {
      assert.fail("must not save evidence");
    },
  };
  let reads = 0;
  for (const overrides of [
    { status: fail },
    { verifyTask: fail },
    { verifyLauncher: fail },
    { status: async () => enabled },
    { status: async () => ({ enabled: false, state: 2 }) },
    { hasHeartbeat: async () => true },
    { status: async () => (reads++ === 0 ? stopped : enabled) },
  ])
    await assert.rejects(
      reconcileMissingWindowsRunnerState({ ...defaults, ...overrides }),
      /validation_failed|windows_runner_still_draining/,
    );
});

test("the PowerShell status query opens the root scheduler folder with one backslash", async () => {
  const { windowsRunnerTaskStatusScript } = (
    await import("../../out/extension/background-runner-windows.cjs")
  ).default;
  const name = "HooshiX.BackgroundRunner.S-1-5-21-1846-1931-1630-1000";
  const script = windowsRunnerTaskStatusScript(name);
  assert.ok(script.includes("GetFolder('\\');"));
  assert.ok(!script.includes("GetFolder('\\\\');"));
  assert.ok(script.includes("GetTask('" + name + "')"));
  assert.throws(
    () => windowsRunnerTaskStatusScript("task'"),
    /invalid_windows_task_name/,
  );
});
