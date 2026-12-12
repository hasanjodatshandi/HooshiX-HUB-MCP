import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import runner from "../../out/extension/background-runner-node.cjs";

test("Runner installs only the runtime bundled in the extension and reuses its stable private path", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hooshix-runner-node-")),
  );
  try {
    const bundle = join(root, "bundle"),
      storage = join(root, "storage");
    const file = process.platform === "win32" ? "node.exe" : "node";
    const bytes = Buffer.from("runtime fixture; not executed");
    const sha = createHash("sha256").update(bytes).digest("hex");
    await mkdir(bundle);
    await writeFile(join(bundle, file), bytes);
    await writeFile(join(bundle, "node.sha256"), sha + "\n");
    const installed = await runner.installBundledRunnerNode(storage, bundle);
    assert.equal(installed, join(storage, "runtime", sha, file));
    assert.deepEqual(await readFile(installed), bytes);
    if (process.platform === "linux")
      assert.equal((await stat(installed)).mode & 0o777, 0o700);
    assert.equal(
      await runner.installBundledRunnerNode(storage, bundle),
      installed,
    );
    await writeFile(installed, "tampered");
    await assert.rejects(
      runner.installBundledRunnerNode(storage, bundle),
      /invalid_installed_runner_runtime/,
    );
    await writeFile(join(bundle, file), "tampered source");
    await assert.rejects(
      runner.installBundledRunnerNode(storage, bundle),
      /invalid_bundled_runner_runtime/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
