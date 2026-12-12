import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import runner from "../../out/extension/background-runner-credential.cjs";

test("Runner credentials are restricted; replacing the token retains the configured HTTPS host", async () => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-runner-secret-"));
  const file = join(root, "runner.json");
  const first = randomBytes(32).toString("base64url");
  const second = randomBytes(32).toString("base64url");
  try {
    await assert.rejects(
      runner.saveRunnerCredential(file, first, "http://example.test"),
      /invalid_runner_origin/,
    );
    await runner.saveRunnerCredential(file, first, "https://example.test");
    assert.deepEqual(await runner.loadRunnerCredential(file), {
      origin: "https://example.test",
      credential: first,
    });
    await runner.saveRunnerCredential(file, second, "https://example.test");
    assert.equal((await runner.loadRunnerCredential(file)).credential, second);
    if (process.platform === "linux") {
      assert.equal((await lstat(file)).mode & 0o777, 0o600);
      await chmod(file, 0o644);
      await assert.rejects(
        runner.loadRunnerCredential(file),
        /unsafe_runner_credential/,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
