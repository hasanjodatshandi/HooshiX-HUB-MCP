import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeFixtureRpc } from "./final-project-file-mcp-fixture.ts";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";
import { createLocalProjectFolders } from "../../out/extension/project-folders.cjs";
import { executeDeviceJob } from "../../out/extension/device-job-handlers.cjs";
import { parseEditFileInput } from "../../out/shared/edit-file-rules.cjs";

test(
  "Execute creates a confirmed file only in its own project; Design remains nonwriting",
  { timeout: 14000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-execute-"));
    const aRoot = join(root, "first");
    const bRoot = join(root, "second");
    await Promise.all([mkdir(aRoot), mkdir(bRoot)]);
    const store = await openProjectStore(join(root, "projects.sqlite"));
    t.after(async () => {
      await store.close();
      await rm(root, { recursive: true, force: true });
    });
    const a = await store.create("owner", {
      name: "First",
      goal: "Fixture",
      requestId: "a",
    });
    const b = await store.create("owner", {
      name: "Second",
      goal: "Fixture",
      requestId: "b",
    });
    if (a.kind !== "ok" || b.kind !== "ok")
      assert.fail("Fixture could not be created");
    const left = a.project.id;
    const right = b.project.id;
    const picker = createLocalProjectFolders();
    const [grantA, grantB] = await Promise.all([
      picker.select("local", left, aRoot, "execute"),
      picker.select("local", right, bRoot, "design"),
    ]);
    assert.ok(grantA && grantB);
    const key = () => randomBytes(32).toString("base64url");
    const hub = createHub(
      { owner: key() },
      {
        verifyPairToken: async (proof) =>
          proof === "test-pair" ? "owner" : null,
        bindProjectFolder: store.workspaces.bind,
        projectExecution: store.workspaces,
        enableFileWrites: true,
        enableFileReads: true,
        enableFileEdits: true,
        enableFileListings: true,
        enableFileDeletes: true,
      },
    );
    const origin = await hub.listen();
    try {
      const post = (path: string, token: string, body?: object) =>
        fetch(origin + path, {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(2200),
        });
      const device = key();
      assert.equal(
        (await post("/pair/oauth", "test-pair", { deviceKey: device })).status,
        200,
      );
      assert.equal((await post("/poll", device)).status, 200);
      assert.equal(
        (
          await post("/project-folders/bind", device, {
            projectId: left,
            folderGrantId: grantA,
            mode: "execute",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await post("/project-folders/bind", device, {
            projectId: right,
            folderGrantId: grantB,
            mode: "design",
          })
        ).status,
        200,
      );
      const mcp = await makeFixtureRpc({ services: { projects: store, hub } });
      t.after(mcp.close);
      const write = hub.writeProjectFile!;
      assert.deepEqual(await write("owner", right, "note.txt", "B"), {
        error: "project_execution_required",
      });
      assert.deepEqual(await write("other", left, "note.txt", "X"), {
        error: "project_execution_required",
      });
      async function run(approved: boolean) {
        const result = mcp.call("project_write_file", {
          projectId: left,
          path: "note.txt",
          text: "A",
        });
        const next = await (await post("/jobs/next", device)).json();
        assert.equal(next.job.operation.name, "project_write_file");
        const ran = await executeDeviceJob(next.job, {
          workFolder: bRoot,
          log() {},
          async approveProjectWrite(req) {
            assert.equal(req.projectId, left);
            const canWrite = () =>
              approved &&
              picker.canExecute("local", req.projectId, req.folderGrantId);
            const local = await picker.resolve(
              "local",
              req.projectId,
              req.folderGrantId,
            );
            return local && canWrite() ? { root: local, canWrite } : undefined;
          },
        });
        assert.ok(ran);
        const response = await post("/jobs/result", device, {
          id: next.job.id,
          ...ran.result,
        });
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
      assert.deepEqual(await read("owner", right, "note.txt", 0, 32768), {
        error: "project_execution_required",
      });
      assert.deepEqual(await read("other", left, "note.txt", 0, 32768), {
        error: "project_execution_required",
      });
      async function readThroughDevice(path: string, revoke = false) {
        const pending =
          path === "note.txt"
            ? mcp.call("project_read_file", { projectId: left, path })
            : read("owner", left, path, 0, 32768);
        const next = await (await post("/jobs/next", device)).json();
        assert.equal(next.job.operation.name, "project_read_file");
        let checks = 0;
        const ran = await executeDeviceJob(next.job, {
          workFolder: bRoot,
          log() {
            assert.fail("Project content must not be logged");
          },
          async resolveProjectRead({ projectId, folderGrantId }) {
            if (revoke && checks++ > 0) return undefined;
            return picker.canExecute("local", projectId, folderGrantId)
              ? picker.resolve("local", projectId, folderGrantId)
              : undefined;
          },
        });
        assert.ok(ran);
        assert.equal(
          (
            await post("/jobs/result", device, {
              id: next.job.id,
              ...ran.result,
            })
          ).status,
          200,
        );
        return pending;
      }
      assert.deepEqual(await readThroughDevice("note.txt"), {
        text: "A",
        nextOffset: null,
      });
      assert.deepEqual(await readThroughDevice("../second/note.txt"), {
        error: "file_unavailable",
      });
      assert.deepEqual(await readThroughDevice("note.txt", true), {
        error: "file_unavailable",
      });
      const list = hub.listProjectFiles!;
      const edit = hub.editProjectFile!;
      const insertion = parseEditFileInput({
        path: "note.txt",
        text: " updated",
        position: { at: "end" },
      })!;
      assert.ok(insertion);
      assert.deepEqual(await list("owner", right, { path: "." }), {
        error: "project_execution_required",
      });
      assert.deepEqual(await edit("owner", right, insertion), {
        error: "project_execution_required",
      });
      assert.deepEqual(await edit("other", left, insertion), {
        error: "project_execution_required",
      });
      await assert.rejects(
        fetch(origin + "/jobs/patch-next", {
          method: "POST",
          headers: { authorization: "Bearer " + device },
          signal: AbortSignal.timeout(200),
        }),
        { name: "TimeoutError" },
      );
      async function runProjectJob<T>(
        pending: Promise<T>,
        name: string,
        approve = false,
      ) {
        const next = await (
          await post(
            name === "project_apply_patch" ? "/jobs/patch-next" : "/jobs/next",
            device,
          )
        ).json();
        assert.equal(next.job.operation.name, name);
        async function resolveProjectRead({
          projectId,
          folderGrantId,
        }: {
          projectId: string;
          folderGrantId: string;
        }) {
          return picker.canExecute("local", projectId, folderGrantId)
            ? picker.resolve("local", projectId, folderGrantId)
            : undefined;
        }
        const ran = await executeDeviceJob(next.job, {
          workFolder: bRoot,
          log() {
            assert.fail("Do not log project input or contents");
          },
          resolveProjectRead,
          async approveProjectWrite(req) {
            if (req.patch) {
              assert.equal(req.skipLocalConfirmation, false);
              assert.equal(req.patch.path, req.path);
            } else assert.deepEqual(req.position, { at: "end" });
            assert.equal(req.projectId, left);
            const root = await resolveProjectRead(req);
            return root && approve
              ? {
                  root,
                  canWrite: () =>
                    picker.canExecute(
                      "local",
                      req.projectId,
                      req.folderGrantId,
                    ),
                }
              : undefined;
          },
        });
        assert.ok(ran);
        assert.equal(
          (
            await post("/jobs/result", device, {
              id: next.job.id,
              ...ran.result,
            })
          ).status,
          200,
        );
        return pending;
      }
      await writeFile(join(bRoot, "second-only.txt"), "B");
      assert.deepEqual(
        await runProjectJob(
          mcp.call("project_list_files", { projectId: left, path: "." }),
          "project_list_files",
        ),
        { entries: [{ name: "note.txt", kind: "file" }], nextCursor: null },
      );
      assert.deepEqual(
        await runProjectJob(
          mcp.call("project_edit_file", {
            projectId: left,
            path: "note.txt",
            text: " updated",
            position: { at: "end" },
          }),
          "project_edit_file",
        ),
        { error: "approval_denied" },
      );
      assert.equal(await readFile(join(aRoot, "note.txt"), "utf8"), "A");
      assert.deepEqual(
        await runProjectJob(
          mcp.call("project_edit_file", {
            projectId: left,
            path: "note.txt",
            text: " updated",
            position: { at: "end" },
          }),
          "project_edit_file",
          true,
        ),
        { edited: true, bytesInserted: 8 },
      );
      assert.equal(
        await readFile(join(aRoot, "note.txt"), "utf8"),
        "A updated",
      );
      assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
      const remove = hub.deleteProjectFile!;
      assert.deepEqual(await remove("owner", right, "note.txt"), {
        error: "project_execution_required",
      });
      assert.deepEqual(await remove("other", left, "note.txt"), {
        error: "project_execution_required",
      });
      async function removeThroughDevice(
        decision: "deny" | "stale" | "dirty" | "approve",
      ) {
        const pending = mcp.call("project_delete_file", {
          projectId: left,
          path: "note.txt",
        });
        const next = await (await post("/jobs/next", device)).json();
        assert.equal(next.job.operation.name, "project_delete_file");
        const ran = await executeDeviceJob(next.job, {
          workFolder: bRoot,
          log() {
            assert.fail("Do not log delete test data");
          },
          hasUnsavedChanges: () => decision === "dirty",
          async approveProjectDelete(req) {
            assert.equal(req.projectId, left);
            assert.equal(req.path, "note.txt");
            if (decision === "deny") return undefined;
            const root = await picker.resolve(
              "local",
              req.projectId,
              req.folderGrantId,
            );
            return root
              ? {
                  root,
                  canWrite: () =>
                    decision !== "stale" &&
                    picker.canExecute(
                      "local",
                      req.projectId,
                      req.folderGrantId,
                    ),
                }
              : undefined;
          },
        });
        assert.ok(ran);
        assert.equal(
          (
            await post("/jobs/result", device, {
              id: next.job.id,
              ...ran.result,
            })
          ).status,
          200,
        );
        return pending;
      }
      assert.deepEqual(await removeThroughDevice("deny"), {
        error: "approval_denied",
      });
      assert.deepEqual(await removeThroughDevice("stale"), {
        error: "approval_denied",
      });
      assert.deepEqual(await removeThroughDevice("dirty"), {
        error: "file_has_unsaved_changes",
      });
      assert.equal(
        await readFile(join(aRoot, "note.txt"), "utf8"),
        "A updated",
      );
      assert.deepEqual(await removeThroughDevice("approve"), { deleted: true });
      assert.deepEqual(await readdir(aRoot), []);
      assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
      await writeFile(join(aRoot, "نمونه.ts"), "first\r\nمتن آزمایش");
      const find = await runProjectJob(
        mcp.call("project_find_files", { projectId: left, query: "*.ts" }),
        "project_discover_files",
      );
      assert.deepEqual(find.entries, [
        {
          path: "نمونه.ts",
          kind: "file",
          size: Buffer.byteLength("first\r\nمتن آزمایش"),
        },
      ]);
      const search = await runProjectJob(
        mcp.call(
          "project_search_code",
          { projectId: left, query: "متن آزمایش" },
          "readonly",
        ),
        "project_discover_files",
      );
      assert.deepEqual(search.entries, [
        { path: "نمونه.ts", kind: "file", line: 2, excerpt: "متن آزمایش" },
      ]);
      const tree = await runProjectJob(
        mcp.call("project_tree", { projectId: left, depth: 1 }),
        "project_discover_files",
      );
      assert.deepEqual(tree.entries, find.entries);
      assert.deepEqual(await readdir(aRoot), ["نمونه.ts"]);
      assert.equal(
        await readFile(join(aRoot, "نمونه.ts"), "utf8"),
        "first\r\nمتن آزمایش",
      );
      assert.deepEqual(
        await mcp.call("project_tree", { projectId: left, path: "../second" }),
        { error: "invalid_input" },
      );
      assert.deepEqual(
        await mcp.call("project_read_file", {
          projectId: left,
          path: "نمونه.ts",
          offset: 0,
          startLine: 1,
          endLine: 2,
        }),
        { error: "invalid_read_range" },
      );
      assert.deepEqual(
        await runProjectJob(
          mcp.call("project_read_file", {
            projectId: left,
            path: "نمونه.ts",
            startLine: 2,
            endLine: 2,
          }),
          "project_read_file_lines",
        ),
        {
          text: "متن آزمایش",
          startLine: 2,
          endLine: 2,
          nextLine: null,
          truncated: false,
        },
      );
      const main = [
        "/*",
        'import "./ghost"',
        "*/",
        'import x from "./dep.js";',
        'import "./dep.ts";',
        'import "external";',
        "export const a = x;",
      ].join("\n");
      const dep = 'import "./main";\nexport default 3;';
      await writeFile(join(aRoot, "main.ts"), main);
      await writeFile(join(aRoot, "dep.ts"), dep);
      const imports = await runProjectJob(
        mcp.call("project_read_file", {
          projectId: left,
          path: "main.ts",
          startLine: 7,
          endLine: 7,
          followImports: true,
        }),
        "project_read_file_imports",
      );
      assert.equal(imports.text, "export const a = x;");
      assert.deepEqual(imports.imports, [
        {
          from: "main.ts",
          specifier: "./dep.js",
          depth: 1,
          status: "read",
          path: "dep.ts",
          text: dep,
          nextOffset: null,
        },
        {
          from: "main.ts",
          specifier: "./dep.ts",
          depth: 1,
          status: "duplicate",
          path: "dep.ts",
        },
        {
          from: "main.ts",
          specifier: "external",
          depth: 1,
          status: "unsupported",
        },
        {
          from: "dep.ts",
          specifier: "./main",
          depth: 2,
          status: "cycle",
          path: "main.ts",
        },
      ]);
      assert.deepEqual(
        await runProjectJob(
          mcp.call("project_read_files", {
            projectId: left,
            paths: ["main.ts", "second-only.txt"],
          }),
          "project_read_files",
        ),
        {
          files: [
            { path: "main.ts", text: main, nextOffset: null },
            { path: "second-only.txt", error: "file_unavailable" },
          ],
        },
      );
      assert.equal(await readFile(join(aRoot, "main.ts"), "utf8"), main);
      const batchDir = join(aRoot, "batch-fixture");
      await mkdir(batchDir);
      try {
        const paths = Array.from(
          { length: 8 },
          (_, i) => "batch-fixture/sample-" + i + ".txt",
        );
        const sample = "complete fixture\n".repeat(900);
        for (const path of paths) await writeFile(join(aRoot, path), sample);
        const short = (await runProjectJob(
          mcp.call("project_read_files", {
            projectId: left,
            paths,
            readFull: false,
          }),
          "project_read_files",
        )) as { files: Array<{ text: string; nextOffset: number }> };
        assert.equal(short.files.length, 8);
        assert.ok(
          short.files.every(
            (row) =>
              Buffer.byteLength(row.text) === 4096 && row.nextOffset === 4096,
          ),
        );
        const full = await runProjectJob(
          mcp.call("project_read_files", {
            projectId: left,
            paths,
            readFull: true,
            chunkBytes: 4,
          }),
          "project_read_files_full",
        );
        assert.deepEqual(full, {
          files: paths.map((path) => ({
            path,
            text: sample,
            nextOffset: null,
          })),
        });
        await writeFile(join(aRoot, paths[0]!), "x".repeat(190 * 1024));
        const limited = await runProjectJob(
          mcp.call("project_read_files", {
            projectId: left,
            paths: paths.slice(0, 2),
            readFull: true,
          }),
          "project_read_files_full",
        );
        assert.deepEqual(limited, {
          files: [
            { path: paths[0], error: "response_limit" },
            { path: paths[1], text: sample, nextOffset: null },
          ],
        });
      } finally {
        await rm(batchDir, { recursive: true, force: true });
      }
      await writeFile(join(aRoot, "ambiguous.txt"), "value value");

      const deniedPreview = await runProjectJob(
        mcp.call("project_preview_patch", {
          projectId: left,
          patches: [
            {
              type: "replace",
              path: "dep.ts",
              find: "default 3",
              text: "default 4",
            },
          ],
        }),
        "project_preview_patch",
      );
      assert.ok(deniedPreview.previewId);
      const deniedApplyArgs = {
        projectId: left,
        previewId: deniedPreview.previewId,
        requestId: "deny-patch",
      };
      const deniedApply = await runProjectJob(
        mcp.call("project_apply_patch", deniedApplyArgs),
        "project_apply_patch",
      );
      assert.deepEqual(deniedApply, {
        requestId: "deny-patch",
        files: [{ path: "dep.ts", error: "approval_denied" }],
      });
      assert.equal(await readFile(join(aRoot, "dep.ts"), "utf8"), dep);
      assert.deepEqual(
        await mcp.call("project_apply_patch", deniedApplyArgs),
        deniedApply,
      );

      const one = await runProjectJob(
        mcp.call("project_edit_file", {
          projectId: left,
          path: "dep.ts",
          replace: { find: "default 3", text: "default 4" },
        }),
        "project_preview_patch",
      );
      assert.ok(one.previewId);
      assert.equal(await readFile(join(aRoot, "dep.ts"), "utf8"), dep);
      const applyOne = {
        projectId: left,
        previewId: one.previewId,
        requestId: "test-replace-receipt",
      };
      assert.deepEqual(
        await mcp.call("project_apply_patch", applyOne, "other"),
        { error: "preview_unavailable" },
      );
      const applied = await runProjectJob(
        mcp.call("project_apply_patch", applyOne),
        "project_apply_patch",
        true,
      );
      assert.deepEqual(applied, {
        requestId: applyOne.requestId,
        files: [{ path: "dep.ts", applied: true }],
      });
      assert.deepEqual(
        await mcp.call("project_apply_patch", applyOne),
        applied,
      );
      assert.deepEqual(
        await mcp.call("project_apply_patch", {
          ...applyOne,
          requestId: "different",
        }),
        { error: "preview_already_claimed" },
      );
      assert.equal(
        await readFile(join(aRoot, "dep.ts"), "utf8"),
        dep.replace("default 3", "default 4"),
      );

      const multi = await runProjectJob(
        mcp.call("project_search_replace_multi", {
          projectId: left,
          paths: ["main.ts", "ambiguous.txt", "dep.ts", "missing.txt"],
          find: "value",
          text: "ready",
        }),
        "project_preview_patch",
      );
      assert.deepEqual(
        multi.files.map((file: { error?: string }) => file.error),
        ["no_match", "multiple_matches", "no_match", "file_unavailable"],
      );
      assert.equal(multi.previewId, null);

      const append = await runProjectJob(
        mcp.call("project_append_file_multi", {
          projectId: left,
          paths: ["main.ts", "dep.ts", "missing.txt"],
          at: "end",
          text: "\n// verified append",
        }),
        "project_preview_patch",
      );
      assert.ok(append.previewId);
      assert.equal(await readFile(join(aRoot, "main.ts"), "utf8"), main);
      await writeFile(join(aRoot, "dep.ts"), "externally changed");
      const applyAppend = {
        projectId: left,
        previewId: append.previewId,
        requestId: "append-once",
      };
      const appended = await runProjectJob(
        mcp.call("project_apply_patch", applyAppend),
        "project_apply_patch",
        true,
      );
      assert.deepEqual(appended, {
        requestId: "append-once",
        files: [
          { path: "main.ts", applied: true },
          { path: "dep.ts", error: "file_changed" },
        ],
      });
      assert.equal(
        await readFile(join(aRoot, "main.ts"), "utf8"),
        main + "\n// verified append",
      );
      assert.equal(
        await readFile(join(aRoot, "dep.ts"), "utf8"),
        "externally changed",
      );
      assert.deepEqual(
        await mcp.call("project_apply_patch", applyAppend),
        appended,
      );
      const cases = [
        ["project_read_file", { path: "note.txt" }],
        ["project_list_files", { path: "." }],
        [
          "project_read_file",
          { path: "note.txt", startLine: 1, endLine: 2, followImports: true },
        ],
        ["project_read_files", { paths: ["note.txt", "second-only.txt"] }],
        ["project_find_files", { query: "*.ts" }],
        ["project_search_code", { query: "متن آزمایش" }],
        ["project_tree", { depth: 1 }],
        ["project_write_file", { path: "note.txt", text: "B" }],
        [
          "project_edit_file",
          { path: "note.txt", text: "B", position: { at: "end" } },
        ],
        ["project_delete_file", { path: "note.txt" }],
      ] as const;
      for (const mode of ["design", "plan"] as const) {
        if (mode === "plan") {
          const planGrant = await picker.select("local", right, bRoot, "plan");
          assert.ok(planGrant);
          assert.equal(
            (
              await post("/project-folders/bind", device, {
                projectId: right,
                folderGrantId: planGrant,
                mode,
              })
            ).status,
            200,
          );
        }
        for (const [tool, args] of cases)
          assert.deepEqual(
            await mcp.call(tool, { ...args, projectId: right }),
            { error: "project_execution_required" },
            tool + " " + mode,
          );
      }
      for (const [tool, args] of cases) {
        assert.deepEqual(
          await mcp.call(tool, { ...args, projectId: left }, "other"),
          { error: "project_execution_required" },
        );
        if (
          [
            "project_write_file",
            "project_edit_file",
            "project_delete_file",
          ].includes(tool)
        )
          assert.ok(
            (await mcp.call(tool, { ...args, projectId: left }, "readonly"))
              .error,
          );
      }
      assert.equal(await readFile(join(bRoot, "note.txt"), "utf8"), "B");
      const replacement = key();
      assert.equal(
        (await post("/pair/oauth", "test-pair", { deviceKey: replacement }))
          .status,
        200,
      );
      assert.equal((await post("/poll", replacement)).status, 200);
      assert.deepEqual(await write("owner", left, "other.txt", "A"), {
        error: "device_unavailable",
      });
      assert.deepEqual(await read("owner", left, "note.txt", 0, 32768), {
        error: "device_unavailable",
      });
    } finally {
      await hub.close();
    }
  },
);
