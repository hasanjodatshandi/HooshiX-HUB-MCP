import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTerminalCommand } from "../../out/extension/terminal.cjs";
import {
  MAX_OUTPUT_BYTES,
  parseTerminalResult,
} from "../../out/shared/terminal.cjs";

test(
  "terminal preserves UTF-8 characters split across chunks",
  { skip: process.platform === "win32" },
  async () => {
    const result = await runTerminalCommand({
      command:
        "printf '\\331'; sleep 0.1; printf '\\205'; printf 'fixture' >&2",
      timeoutMs: 2000,
    });
    assert.deepEqual(result, {
      stdout: "م",
      stderr: "fixture",
      exitCode: 0,
      timedOut: false,
      truncated: false,
    });
  },
);

test(
  "terminal timeout stops a shell whose children still have its pipes open",
  { skip: process.platform === "win32", timeout: 5000 },
  async () => {
    const start = performance.now();
    const result = await runTerminalCommand({
      command: "sleep 3 & wait",
      timeoutMs: 1000,
    });
    assert.ok("timedOut" in result && result.timedOut);
    assert.ok(performance.now() - start < 2400);
  },
);

test(
  "terminal caps decoded output including replacement characters for malformed UTF-8",
  { skip: process.platform === "win32" },
  async () => {
    const node = "'" + process.execPath.replace(/'/g, "'\\''") + "'";
    const result = await runTerminalCommand({
      command:
        node + " -e 'process.stdout.write(Buffer.alloc(4 * 1024 * 1024, 255))'",
      timeoutMs: 4000,
    });
    assert.ok("stdout" in result);
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.endsWith("...[truncated]"));
    assert.ok(Buffer.byteLength(result.stdout) <= MAX_OUTPUT_BYTES);
    assert.deepEqual(parseTerminalResult(result), result);
  },
);

test(
  "terminal rejects a missing working directory and honours a cancelled password prompt",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-terminal-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    assert.deepEqual(
      await runTerminalCommand(
        { command: "printf fixture", cwd: "missing", timeoutMs: 1000 },
        { defaultCwd: root },
      ),
      { error: "invalid_input" },
    );
    let prompts = 0;
    const result = await runTerminalCommand(
      { command: "printf sudo-fixture", timeoutMs: 1000 },
      {
        defaultCwd: root,
        async requestPassword() {
          prompts++;
          return undefined;
        },
      },
    );
    assert.equal(prompts, 1);
    assert.deepEqual(result, { error: "sudo_cancelled" });
  },
);

test(
  "terminal keeps JSON-escaped output within the device response budget",
  { skip: process.platform === "win32" },
  async () => {
    const node = "'" + process.execPath.replace(/'/g, "'\\''") + "'";
    const result = await runTerminalCommand({
      command:
        node + " -e 'process.stdout.write(Buffer.alloc(6 * 1024 * 1024))'",
      timeoutMs: 4000,
    });
    assert.ok("stdout" in result);
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.endsWith("...[truncated]"));
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 32_000_000);
  },
);
