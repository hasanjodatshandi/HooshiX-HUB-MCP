import assert from "node:assert/strict";
import test from "node:test";
import { executeTerminalCommand } from "../../out/server/tools/terminal-command.js";

const success = { stdout: "1.0", stderr: "", exitCode: 0, timedOut: false };
const failure = { stdout: "", stderr: "failed", exitCode: 2, timedOut: false };
const node = "node --version";
const npm = "npm --version";
const git = "git --version";

function stages(value: Awaited<ReturnType<typeof executeTerminalCommand>>) {
  assert.ok("results" in value);
  return value.results.map(({ status }) => status);
}

test("single diagnostic returns explicit exit and bounded output", async () => {
  const result = await executeTerminalCommand({ command: node }, async (value) => {
    assert.equal(value, node);
    return { ...success, stdout: "r".repeat(9000) };
  });
  assert.ok("results" in result);
  assert.equal(result.mode, "single");
  assert.equal(result.status, "complete");
  assert.equal(result.results[0]?.exitCode, 0);
  assert.equal(result.results[0]?.stdout?.length, 4096);
  assert.equal(result.results[0]?.truncated, true);
});

test("series stops on failure by default and can explicitly continue confirmed failures", async () => {
  for (const stopOnFailure of [undefined, false]) {
    const seen: string[] = [];
    const result = await executeTerminalCommand({ commands: [node, npm], stopOnFailure }, async (value) => {
      seen.push(value);
      return value === node ? failure : success;
    });
    assert.deepEqual(seen, stopOnFailure === false ? [node, npm] : [node]);
    assert.deepEqual(stages(result), ["failed", stopOnFailure === false ? "complete" : "skipped"]);
  }
});

test("parallel diagnostics actually overlap, while the result follows input order", async () => {
  const waiting: Array<() => void> = [];
  const task = executeTerminalCommand({ commands: [node, npm], mode: "parallel" }, (value) =>
    new Promise((resolve) => waiting.push(() => resolve({ ...success, stdout: value }))),
  );
  assert.equal(waiting.length, 2);
  waiting[1]!();
  waiting[0]!();
  const result = await task;
  assert.ok("results" in result);
  assert.deepEqual(result.results.map((entry) => entry.stdout), [node, npm]);
});

test("only confirmed success or failure can start its conditional branch", async () => {
  for (const [outcome, branch] of [[success, npm], [failure, git],
    [{ ...success, timedOut: true }, undefined], [{ error: "device_unavailable" }, undefined]] as const) {
    const seen: string[] = [];
    const result = await executeTerminalCommand({ command: node, onSuccess: npm, onFailure: git }, async (value) => {
      seen.push(value);
      return value === node ? outcome : success;
    });
    assert.ok("results" in result);
    assert.deepEqual(seen, branch ? [node, branch] : [node]);
    if (!branch) assert.deepEqual(stages(result).slice(1), ["skipped", "skipped"]);
  }
});

test("invalid or ambiguous plans never dispatch even their valid first stage", async () => {
  for (const request of [{ command: "unlisted command" },
    { command: node, onSuccess: "not approved" },
    { command: node, commands: [git] },
    { commands: [node, git, npm, node, git] },
    { commands: [node], mode: "parallel", stopOnFailure: false },
    { command: node, cwd: "other" }]) {
    assert.deepEqual(await executeTerminalCommand(request, async () => {
      assert.fail("unexpected dispatch");
    }), { error: "invalid_input" });
  }
});
