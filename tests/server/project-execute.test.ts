import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeFixtureRpc } from "./final-project-file-mcp-fixture.ts";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";
import { executeDeviceJob } from "../../out/extension/device-job-handlers.cjs";
import { parseEditFileInput } from "../../out/extension/edit-file-rules.cjs";

test("Execute creates a confirmed file only in its own project; Design remains nonwriting", { timeout: 14000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hooshix-execute-"));
  const aRoot = join(root, "first");
  const bRoot = join(root, "second");
  await Promise.all([mkdir(aRoot), mkdir(bRoot)]);
  const store = openProjectStore(join(root, "projects.sqlite"));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const a = store.create("owner", { name: "First", goal: "Fixture", requestId: "a" });
  const b = store.create("owner", { name: "Second", goal: "Fixture", requestId: "b" });
  if (a.kind !== "ok" || b.kind !== "ok") assert.fail("Fixture could not be created");
  const left = a.project.id;
  const right = b.project.id;
  const picker = createLocalProjectFolders();
  const [grantA, grantB] = await Promise.all([
    picker.select("local", left, aRoot, "execute"), picker.select("local", right, bRoot, "design"),
  ]);
  assert.ok(grantA && grantB);
  const key = () => randomBytes(32).toString("base64url");
  const hub = createHub({ owner: key() }, {
    verifyPairToken: async (proof) => proof === "test-pair" ? "owner" : null,
    bindProjectFolder: store.workspaces.bind, projectExecution: store.workspaces, enableFileWrites: true, enableFileReads: true, enableFileEdits: true, enableFileListings: true, enableFileDeletes: true,
  });
  const origin = await hub.listen();
  try {
    const post = (path: string, token: string, body?: object) => fetch(origin + path, {
      method: "POST", headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(2200),
    });
    const device = key();
    assert.equal((await post("/pair/oauth", "test-pair", { deviceKey: device })).status, 200);
    assert.equal((await post("/poll", device)).status, 200);
    assert.equal((await post("/project-folders/bind", device, { projectId: left, folderGrantId: grantA, mode: "execute" })).status, 200);
    assert.equal((await post("/project-folders/bind", device, { projectId: right, folderGrantId: grantB, mode: "design" })).status, 200);
    const mcp = await makeFixtureRpc({ services: { projects: store, hub } });
    t.after(mcp.close);
    const write = hub.writeProjectFile!;
    assert.deepEqual(await write("owner", right, "note.txt", "B"), { error: "project_execution_required" });
    assert.deepEqual(await write("other", left, "note.txt", "X"), { error: "project_execution_required" });
    async function run(approved: boolean) {
      const result = mcp.call("project_write_file", { projectId: left, path: "note.txt", text: "A" });
      const next = await (await post("/jobs/next", device)).json();
      assert.equal(next.job.operation.name, "project_write_file");
      const ran = await executeDeviceJob(next.job, {
        workFolder: bRoot, log() {},
        async approveProjectWrite(req) {
          assert.equal(req.projectId, left);
          const canWrite = () => approved && picker.canExecute("local", req.projectId, req.folderGrantId);
          const local = await picker.resolve("local", req.projectId, req.folderGrantId);
          return local && canWrite() ? { root: local, canWrite } : undefined;
        },
      });
      assert.ok(ran);
      const response = await post("/jobs/result", device, { id: next.job.id, ...ran.result });
      assert.equal(response.status, 200);
      return result;
    }
    assert.deepEqual(await run(false), { error: "approval_denied" });
    assert.deepEqual(await readdir(aRoot), []);
    assert.deepEqual(await run(true), { created: true, bytesWritten: 1 });
    assert.equal(await readFile(join(aRoot, "note.txt"), "utf8"), "A");
    assert.deepEqual(await readdir(bRoot), []);
    assert.deepEqual(await run(true), { error: "file_exists" });
    await writeFile(join(bRoot, "note.txt"), "B");
    const read = hub.readProjectFile!;
    assert.deepEqual(await read("owner", right, "note.txt", 0, 32768), { error: "project_execution_required" });
    assert.deepEqual(await read("other", left, "note.txt", 0, 32768), { error: "project_execution_required" });
    async function readThroughDevice(path: string, revoke = false) {
      const pending = path === "note.txt"
        ? mcp.call("project_read_file", { projectId: left, path })
        : read("owner", left, path, 0, 32768);
      const next = await (await post("/jobs/next", device)).json();
      assert.equal(next.job.operation.name, "project_read_file");
      let checks = 0;
      const ran = await executeDeviceJob(next.job, {
        workFolder: bRoot, log() { assert.fail("Project content must not be logged"); },
        async resolveProjectRead({ projectId, folderGrantId }) {
          if (revoke && checks++ > 0) return undefined;
          return picker.canExecute("local", projectId, folderGrantId)
            ? picker.resolve("local", projectId, folderGrantId) : undefined;
        },
      });
      assert.ok(ran);
      assert.equal((await post("/jobs/result", device, { id: next.job.id, ...ran.result })).status, 200);
      return pending;
    }
    assert.deepEqual(await readThroughDevice("note.txt"), { text: "A", nextOffset: null });
    assert.deepEqual(await readThroughDevice("../second/note.txt"), { error: "file_unavailable" });
    assert.deepEqual(await readThroughDevice("note.txt", true), { error: "file_unavailable" });
    const list = hub.listProjectFiles!;
    const edit = hub.editProjectFile!;
    const insertion = parseEditFileInput({ path: "note.txt", text: " updated", position: { at: "end" } })!;
    assert.ok(insertion);
    assert.deepEqual(await list("owner", right, { path: "." }), { error: "project_execution_required" });
    assert.deepEqual(await edit("owner", right, insertion), { error: "project_execution_required" });
    assert.deepEqual(await edit("other", left, insertion), { error: "project_execution_required" });
    async function runProjectJob<T>(pending: Promise<T>, name: string, approve = false) {
      const next = await (await post("/jobs/next", device)).json();
      assert.equal(next.job.operation.name, name);
      async function resolveProjectRead({ projectId, folderGrantId }: { projectId: string; folderGrantId: string }) {
        return picker.canExecute("local", projectId, folderGrantId)
          ? picker.resolve("local", projectId, folderGrantId) : undefined;
      }
      const ran = await executeDeviceJob(next.job, {
        workFolder: bRoot, log() { assert.fail("Do not log project input or contents"); },
        resolveProjectRead,
        async approveProjectWrite(req) {
          assert.deepEqual(req.position, { at: "end" });
          assert.equal(req.projectId, left);
          const root = await resolveProjectRead(req);
          return root && approve ? { root, canWrite: () => picker.canExecute("local", req.projectId, req.folderGrantId) } : undefined;
        },
      });
      assert.ok(ran);
      assert.equal((await post("/jobs/result", device, { id: next.job.id, ...ran.result })).status, 200);
      return pending;
    }
    await writeFile(join(bRoot, "second-only.txt"), "B");
    assert.deepEqual(await runProjectJob(mcp.call("project_list_files", { projectId: left, path: "." }), "project_list_files"),
      { entries: [{ name: "note.txt", kind: "file" }], nextCursor: null });
    assert.deepEqual(await runProjectJob(mcp.call("project_edit_file", { projectId: left, path: "note.txt", text: " updated", position: { at: "end" } }), "project_edit_file"), { error: "approval_denied" });
    assert.equal(await readFile(join(aRoot, "note.txt"), "utf8"), "A");
    assert.deepEqual(await runProjectJob(mcp.call("project_edit_file", { projectId: left, path: "note.txt", text: " updated", position: { at: "end" } }), "project_edit_file", true), { edited: true, bytesInserted: 8 });
    assert.equal(await readFile(join(aRoot, "note.txt"), "utf8"), "A updated");
    assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
    const remove = hub.deleteProjectFile!;
    assert.deepEqual(await remove("owner", right, "note.txt"), { error: "project_execution_required" });
    assert.deepEqual(await remove("other", left, "note.txt"), { error: "project_execution_required" });
    async function removeThroughDevice(decision: "deny" | "stale" | "dirty" | "approve") {
      const pending = mcp.call("project_delete_file", { projectId: left, path: "note.txt" });
      const next = await (await post("/jobs/next", device)).json();
      assert.equal(next.job.operation.name, "project_delete_file");
      const ran = await executeDeviceJob(next.job, {
        workFolder: bRoot, log() { assert.fail("Do not log delete test data"); },
        hasUnsavedChanges: () => decision === "dirty",
        async approveProjectDelete(req) {
          assert.equal(req.projectId, left);
          assert.equal(req.path, "note.txt");
          if (decision === "deny") return undefined;
          const root = await picker.resolve("local", req.projectId, req.folderGrantId);
          return root ? { root, canWrite: () => decision !== "stale" && picker.canExecute("local", req.projectId, req.folderGrantId) } : undefined;
        },
      });
      assert.ok(ran);
      assert.equal((await post("/jobs/result", device, { id: next.job.id, ...ran.result })).status, 200);
      return pending;
    }
    assert.deepEqual(await removeThroughDevice("deny"), { error: "approval_denied" });
    assert.deepEqual(await removeThroughDevice("stale"), { error: "approval_denied" });
    assert.deepEqual(await removeThroughDevice("dirty"), { error: "file_has_unsaved_changes" });
    assert.equal(await readFile(join(aRoot, "note.txt"), "utf8"), "A updated");
    assert.deepEqual(await removeThroughDevice("approve"), { deleted: true });
    assert.deepEqual(await readdir(aRoot), []);
    assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
    const cases = [
      ["project_read_file", { path: "note.txt" }], ["project_list_files", { path: "." }],
      ["project_write_file", { path: "note.txt", text: "B" }],
      ["project_edit_file", { path: "note.txt", text: "B", position: { at: "end" } }],
      ["project_delete_file", { path: "note.txt" }],
    ] as const;
    for (const mode of ["design", "plan"] as const) {
      if (mode === "plan") {
        const planGrant = await picker.select("local", right, bRoot, "plan");
        assert.ok(planGrant);
        assert.equal((await post("/project-folders/bind", device, { projectId: right, folderGrantId: planGrant, mode })).status, 200);
      }
      for (const [tool, args] of cases)
        assert.deepEqual(await mcp.call(tool, { ...args, projectId: right }), { error: "project_execution_required" }, tool + " " + mode);
    }
    for (const [tool, args] of cases) {
      assert.deepEqual(await mcp.call(tool, { ...args, projectId: left }, "other"), { error: "project_execution_required" });
      if (tool !== "project_read_file" && tool !== "project_list_files")
        assert.ok((await mcp.call(tool, { ...args, projectId: left }, "readonly")).error);
    }
    assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
    const replacement = key();
    assert.equal((await post("/pair/oauth", "test-pair", { deviceKey: replacement })).status, 200);
    assert.equal((await post("/poll", replacement)).status, 200);
    assert.deepEqual(await write("owner", left, "other.txt", "A"), { error: "device_unavailable" });
    assert.deepEqual(await read("owner", left, "note.txt", 0, 32768), { error: "device_unavailable" });
  } finally { await hub.close(); }
});
