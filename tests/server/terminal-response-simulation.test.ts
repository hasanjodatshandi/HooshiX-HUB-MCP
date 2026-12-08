import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

type Result =
  | { stdout: string; stderr: string; exitCode: number; timedOut: false }
  | { error: "spawn_failed" | "timeout" };

const TIMEOUT_MS = 100;
const OUTPUT_LIMIT = 16;

// This fixture has no executable, arguments, or access to child_process.
function simulatedRunner(t: TestContext) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: t.mock.fn(),
  });
  const spawn = t.mock.fn(() => child);
  const run = t.mock.fn(async (): Promise<Result> => {
    const proc = spawn();
    return new Promise<Result>((resolve) => {
      const output = { stdout: "", stderr: "" };
      let settled = false;
      const finish = (result: Result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({ error: "timeout" });
        proc.kill();
      }, TIMEOUT_MS);
      for (const stream of ["stdout", "stderr"] as const) {
        proc[stream].on("data", (chunk: string) => {
          if (settled) return;
          const available =
            OUTPUT_LIMIT - output.stdout.length - output.stderr.length;
          output[stream] += chunk.slice(0, available);
          if (chunk.length > available) {
            output[stream] += "...[truncated]";
            finish({ ...output, exitCode: 1, timedOut: false });
            proc.kill();
          }
        });
      }
      proc.once("error", () => finish({ error: "spawn_failed" }));
      proc.once("close", (exitCode: number) =>
        finish({ ...output, exitCode, timedOut: false }),
      );
    });
  });
  return { child, spawn, run };
}

// Validate the fixture response against the SDK contract without loading the hub.
function setup(t: TestContext) {
  const { child, spawn, run } = simulatedRunner(t);
  const reply = run().then((result) =>
    CallToolResultSchema.parse(
      "error" in result
        ? { isError: true, content: [{ type: "text", text: result.error }] }
        : {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
          },
    ),
  );
  assert.equal(spawn.mock.callCount(), 1);
  assert.deepEqual(spawn.mock.calls[0]?.arguments, []);
  return { child, reply };
}

function success(result: Result) {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function failure(error: string) {
  return { isError: true, content: [{ type: "text", text: error }] };
}

test("terminal MCP response preserves stdout chunks and a zero exit code", async (t) => {
  const { child, reply } = setup(t);
  child.stdout.emit("data", "alpha\n");
  child.stdout.emit("data", "beta\n");
  child.emit("close", 0);
  assert.deepEqual(
    await reply,
    success({
      stdout: "alpha\nbeta\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }),
  );
});

test("terminal MCP response preserves stderr and a nonzero exit code", async (t) => {
  const { child, reply } = setup(t);
  child.stderr.emit("data", "fixture error\n");
  child.emit("close", 1);
  assert.deepEqual(
    await reply,
    success({
      stdout: "",
      stderr: "fixture error\n",
      exitCode: 1,
      timedOut: false,
    }),
  );
});

test("terminal MCP response propagates a simulated spawn failure", async (t) => {
  const { child, reply } = setup(t);
  child.emit("error", new Error("ENOENT"));
  assert.deepEqual(await reply, failure("spawn_failed"));
});

test("terminal MCP response propagates a simulated timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { child, reply } = setup(t);
  t.mock.timers.tick(TIMEOUT_MS);
  assert.equal(child.kill.mock.callCount(), 1);
  assert.deepEqual(await reply, failure("timeout"));
});

test("terminal MCP response preserves the simulated truncation marker", async (t) => {
  const { child, reply } = setup(t);
  child.stdout.emit("data", "x".repeat(OUTPUT_LIMIT + 1));
  assert.equal(child.kill.mock.callCount(), 1);
  assert.deepEqual(
    await reply,
    success({
      stdout: "x".repeat(OUTPUT_LIMIT) + "...[truncated]",
      stderr: "",
      exitCode: 1,
      timedOut: false,
    }),
  );
});
