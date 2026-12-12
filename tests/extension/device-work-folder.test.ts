import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import module from "../../out/extension/device-work-folder.cjs";

test("local tools use a confirmed workspace or custom folder, and requires explicit selection for a filesystem root", async () => {
  const base = await mkdtemp(join(tmpdir(), "hooshix-work-folder-"));
  const project = join(base, "project");
  const other = join(base, "other");
  try {
    await Promise.all([mkdir(project), mkdir(other)]);
    assert.equal(
      await module.resolveDeviceWorkFolder(undefined, [project]),
      undefined,
    );
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "workspace" }, [project]),
      await realpath(project),
    );
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "workspace" }, [
        project,
        other,
      ]),
      undefined,
    );
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "custom", path: other }, [
        project,
      ]),
      await realpath(other),
    );
    const drive = await realpath(parse(base).root);
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "workspace" }, [drive]),
      undefined,
    );
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "custom", path: drive }, [
        project,
      ]),
      drive,
    );
    assert.equal(await module.isBroadDeviceFolder(drive), true);
    assert.equal(
      await module.resolveDeviceWorkFolder({ mode: "disabled" }, [project]),
      undefined,
    );
  } finally {
    await rm(base, { force: true, recursive: true });
  }
});
