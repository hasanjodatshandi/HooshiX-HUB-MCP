import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import native from "../../out/extension/native-file-write-bridge.cjs";
import common from "../../out/shared/write-file-rules.cjs";

const filename =
  process.platform === "win32"
    ? "hooshix-native-file-writer.exe"
    : "hooshix-native-file-writer";
const binary = new URL(
  "../../out/extension/native/" + filename,
  import.meta.url,
);

test(
  "native writer creates, never replaces, and stops before publishing on revocation",
  {
    skip:
      !existsSync(binary) && process.env.HOOSHIX_REQUIRE_NATIVE_WRITER !== "1",
  },
  async () => {
    assert.ok(
      existsSync(binary),
      "Build the native file writer for this platform first",
    );
    const dir = await mkdtemp(join(tmpdir(), "hooshix-native-test-"));
    try {
      const root = await realpath(dir);
      const input = common.parseWriteFileInput({
        path: "گزارش.md",
        text: "متن آزمایش\n",
      });
      const revoked = common.parseWriteFileInput({
        path: "revoked.md",
        text: "not published",
      });
      assert.ok(input && revoked);
      assert.equal(
        await native.writeViaNativeHelper(root, input, () => true),
        "CREATED",
      );
      assert.deepEqual(
        await readFile(join(root, input.path), "utf8"),
        input.text,
      );
      assert.equal(
        await native.writeViaNativeHelper(root, input, () => true),
        "EXISTS",
      );
      let checks = 0;
      assert.equal(
        await native.writeViaNativeHelper(root, revoked, () => ++checks === 1),
        "UNAVAILABLE",
      );
      assert.deepEqual(await readdir(root), [input.path]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
