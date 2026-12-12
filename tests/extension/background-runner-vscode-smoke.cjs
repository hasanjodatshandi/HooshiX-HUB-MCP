/* Linux smoke test: execute actual registered VS Code commands in a disposable profile.
 * Run after build:extension with: node tests/extension/background-runner-vscode-smoke.cjs
 * Requires a graphical VS Code session, Node 24+, and a working user systemd instance.
 */
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { basename, join } = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

function systemctl(...args) {
  return execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    timeout: 5000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function replaceExactly(source, from, to) {
  assert.equal(
    source.split(from).length,
    2,
    "Unexpected compiled extension controls",
  );
  return source.replace(from, to);
}

function launch() {
  assert.equal(process.platform, "linux");
  assert.ok(Number(process.versions.node.split(".")[0]) >= 24);
  systemctl("show-environment");
  const source = join(__dirname, "..", "..");
  const root = mkdtempSync(join(tmpdir(), "hooshix-runner-vscode-"));
  const unitName =
    "hooshix-background-preview-test-" +
    basename(root).split("-").at(-1) +
    ".service";
  assert.match(
    unitName,
    /^hooshix-background-preview-test-[a-zA-Z0-9]+\.service$/,
  );
  const unitPath = join(homedir(), ".config", "systemd", "user", unitName);
  assert.throws(() => lstatSync(unitPath), { code: "ENOENT" });
  try {
    const dev = join(root, "extension");
    mkdirSync(join(dev, "out"), { recursive: true });
    cpSync(join(source, "package.json"), join(dev, "package.json"));
    for (const name of [
      "extension.cjs",
      "connection-config.json",
      "device-job-config.json",
      "extension",
      "shared",
    ]) {
      cpSync(join(source, "out", name), join(dev, "out", name), {
        recursive: true,
      });
    }
    const controlsFile = join(
      dev,
      "out",
      "extension",
      "background-runner-controls.cjs",
    );
    let controls = readFileSync(controlsFile, "utf8");
    // All substitutions apply only to this copy: keep real command registration and manager.
    controls = replaceExactly(
      controls,
      "function createBackgroundRunnerControls(context, source) {",
      "function createBackgroundRunnerControls(context, source) {\n    source = undefined;",
    );
    controls = replaceExactly(
      controls,
      "            storage,\n            bundledWorker,",
      "            storage,\n            bundledWorker,\n            unitName: " +
        JSON.stringify(unitName) +
        ",",
    );
    controls = replaceExactly(
      controls,
      "(await (0, background_runner_node_cjs_1.installBundledRunnerNode)(storage))",
      JSON.stringify(process.execPath),
    );
    controls = replaceExactly(
      controls,
      "catch (error) {\n            const message =",
      'catch (error) {\n            console.error("VS_CODE_RUNNER_FAILURE", error?.code, error?.message);\n            const message =',
    );
    writeFileSync(controlsFile, controls);
    const viewFile = join(dev, "out", "extension", "connection-view.cjs");
    let view = readFileSync(viewFile, "utf8");
    view = replaceExactly(
      view,
      '                return [\n                    treeItem("Status: ',
      '                const runnerSmokeRows = [\n                    treeItem("Status: ',
    );
    view = replaceExactly(
      view,
      "                    memoriesPanel,\n                    ...(actions ? jobPanels : []),\n                ];",
      [
        "                    memoriesPanel,",
        "                    ...(actions ? jobPanels : []),",
        "                ];",
        '                require("node:fs").writeFileSync(' +
          JSON.stringify(join(root, "sidebar.json")) +
          ", JSON.stringify(runnerSmokeRows.map((row) => row.command?.command)));",
        "                return runnerSmokeRows;",
      ].join("\n"),
    );
    writeFileSync(viewFile, view);

    const testFolder = join(root, "workspace");
    mkdirSync(testFolder);
    const result = spawnSync(
      "code",
      [
        "--verbose",
        "--user-data-dir=" + join(root, "profile"),
        "--extensions-dir=" + join(root, "plugins"),
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--disable-telemetry",
        "--disable-updates",
        "--extensionDevelopmentPath=" + dev,
        "--extensionTestsPath=" + __filename,
        testFolder,
      ],
      {
        env: {
          ...process.env,
          HOOSHIX_VSCODE_SMOKE_ROOT: root,
          HOOSHIX_VSCODE_SMOKE_UNIT: unitName,
        },
        encoding: "utf8",
        timeout: 35000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const output = (result.stdout || "") + "\n" + (result.stderr || "");
    const report = output
      .split("\n")
      .filter((line) =>
        /AssertionError|VS_CODE_RUNNER|TypeError|could not|systemctl|extension tests|failed to|unsupported|testRunner/i.test(
          line,
        ),
      )
      .slice(-30)
      .map((line) => line.slice(0, 330))
      .join("\n");
    assert.ifError(result.error);
    assert.equal(result.status, 0, "Exit " + result.status + "\n" + report);
    assert.ok(existsSync(join(root, "receipt.txt")), report);
    assert.equal(
      readFileSync(join(root, "receipt.txt"), "utf8"),
      "enabled\ndisabled\n",
      report,
    );
    console.log("VS_CODE_RUNNER_ENABLED\nVS_CODE_RUNNER_DISABLED");
  } finally {
    if (existsSync(unitPath)) {
      const current = readFileSync(unitPath, "utf8");
      if (
        current.startsWith("# Owned by HooshiX local runner preview\n") &&
        current.includes(root + "/")
      ) {
        try {
          systemctl("disable", "--now", unitName);
        } finally {
          rmSync(unitPath);
          systemctl("daemon-reload");
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
  assert.throws(() => lstatSync(unitPath), { code: "ENOENT" });
  console.log("VS_CODE_RUNNER_ISOLATED_UNIT_CLEANED");
}

async function until(check) {
  for (let i = 0; i < 35; i++) {
    if (check()) return;
    await sleep(100);
  }
  assert.fail("Timed out waiting for the local preview runner");
}

exports.run = async function run() {
  const vscode = require("vscode");
  const root = process.env.HOOSHIX_VSCODE_SMOKE_ROOT;
  const unit = process.env.HOOSHIX_VSCODE_SMOKE_UNIT;
  assert.ok(root && unit && vscode.workspace.isTrusted);
  assert.match(unit, /^hooshix-background-preview-test-[a-zA-Z0-9]+\.service$/);
  const manifest = vscode.extensions.getExtension(
    "hooshix.hooshix-mcp-hub-preview",
  );
  assert.ok(
    manifest && manifest.extensionPath === join(root, "extension"),
    "Must run in an isolated extension host",
  );
  await manifest.activate();
  await vscode.commands.executeCommand(
    "workbench.view.extension.hooshix-sidebar",
  );
  const sidebarPath = join(root, "sidebar.json");
  const toggle = "hooshixHub.toggleBackgroundRunner";
  await until(
    () =>
      existsSync(sidebarPath) &&
      JSON.parse(readFileSync(sidebarPath, "utf8")).includes(toggle),
  );
  const names = await vscode.commands.getCommands(true);
  assert.throws(
    () => lstatSync(join(homedir(), ".config", "systemd", "user", unit)),
    { code: "ENOENT" },
  );
  assert.ok(names.includes(toggle));
  await vscode.commands.executeCommand(toggle);
  assert.equal(systemctl("is-enabled", unit), "enabled");
  assert.equal(systemctl("is-active", unit), "active");
  const fields = readFileSync(
    join(homedir(), ".config", "systemd", "user", unit),
    "utf8",
  );
  const heartbeat = fields.match(/^ExecStart=\S+ \S+ (\S+)$/m)?.[1];
  assert.ok(heartbeat?.startsWith(root + "/"));
  await until(
    () =>
      existsSync(heartbeat) &&
      JSON.parse(readFileSync(heartbeat)).accepting === true,
  );
  writeFileSync(join(root, "receipt.txt"), "enabled\n");
  console.log("VS_CODE_RUNNER_ENABLED");
  await vscode.commands.executeCommand(toggle);
  await until(
    () =>
      systemctl("show", "--property=ActiveState", "--value", unit) ===
      "inactive",
  );
  assert.throws(
    () => systemctl("is-enabled", unit),
    (error) => error.stdout.trim() === "disabled",
  );
  require("node:fs").appendFileSync(join(root, "receipt.txt"), "disabled\n");
  console.log("VS_CODE_RUNNER_DISABLED");
};

if (require.main === module) launch();
