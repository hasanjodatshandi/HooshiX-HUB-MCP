import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import bridge from "../../out/extension/native-file-mutation-bridge.cjs";

test("the native mutation bridge frames edits and aborts a mutation after local access is revoked", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hooshix-mutation-bridge-")),
  );
  const request = {
    root,
    input: { path: "fixture.txt", segments: ["fixture.txt"] },
    deadline: Date.now() + 5000,
  };
  const helper = (payload: string, expected: string, reply: string) => {
    const script = [
      "process.stdout.write(" +
        JSON.stringify("READY " + Buffer.byteLength(payload) + "\n") +
        ");",
      "setImmediate(() => process.stdout.write(" +
        JSON.stringify(payload) +
        "));",
      "const chunks = [];",
      "process.stdin.on('data', v => chunks.push(v));",
      "process.stdin.on('end', () => {",
      "if (Buffer.concat(chunks).toString() !== " +
        JSON.stringify(expected) +
        ") process.exitCode = 2;",
      "else process.stdout.write(" + JSON.stringify(reply + "\n") + ");",
      "});",
    ].join("\n");
    // The bridge uses only the spawn overload with stdin/stdout piped and stderr ignored.
    return (() =>
      spawn(process.execPath, ["-e", script], {
        stdio: ["pipe", "pipe", "ignore"],
      })) as unknown as typeof spawn;
  };
  try {
    assert.equal(
      await bridge.mutateViaNativeHelper(
        {
          ...request,
          mode: "edit",
          canWrite: () => true,
          prepare(original) {
            assert.equal(original.toString(), "before");
            return Buffer.from("after");
          },
        },
        helper("before", "COMMIT 5\nafter", "EDITED"),
      ),
      "EDITED",
    );
    let checks = 0;
    assert.equal(
      await bridge.mutateViaNativeHelper(
        {
          ...request,
          mode: "delete",
          canWrite: () => ++checks === 1,
          prepare() {
            throw new Error("must not reach prepare");
          },
        },
        helper("", "ABORT\n", "DELETED"),
      ),
      "UNAVAILABLE",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
