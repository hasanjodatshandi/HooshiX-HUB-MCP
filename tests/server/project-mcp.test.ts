import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import type { ToolServices } from "../../src/server/tools/register-tools.js";
import { publicDeviceId } from "../../out/server/devices/domain.js";
import { createMcpServer } from "../../out/mcp-server.js";
import { openProjectStore } from "../../out/server/project-store.js";

const resource = "https://resource.invalid/mcp";
const issuer = "https://issuer.invalid";
const { publicKey, privateKey } = await generateKeyPair("ES256");
const read = "mcp:projects:read";
const write = "mcp:projects:write";
async function token(subject: string, ...scopes: string[]) {
  return new SignJWT({ scope: ["mcp:status:read", ...scopes].join(" ") })
    .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(resource)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("2 minutes")
    .sign(privateKey);
}

async function start(path: string, hub?: ToolServices["hub"]) {
  const store = await openProjectStore(path);
  const app = createMcpServer({
    issuer,
    resource,
    allowedSubjects: ["a", "b"],
    resolveKey: async () => publicKey,
    services: { projects: store, ...(hub ? { hub } : {}) },
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    store,
    async request(bearer: string, method: string, params: object = {}) {
      const response = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      return response.json();
    },
    async metadata() {
      return (
        await fetch(url + "/.well-known/oauth-protected-resource/mcp")
      ).json();
    },
    async close() {
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        await store.close();
      }
    },
  };
}

test("MCP task archive is reversible and checkpoint history preserves older decisions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "projects.sqlite");
  let hub = await start(dbPath);
  let live = true;
  const owner = await token("a", read, write);
  const readonly = await token("a", read);
  const other = await token("b", read, write);
  const call = (name: string, args: object, bearer = owner) =>
    hub.request(bearer, "tools/call", { name, arguments: args });
  const result = async (name: string, args: object, bearer = owner) =>
    (await call(name, args, bearer)).result?.structuredContent;
  try {
    const { project } = await result("project_create", {
      name: "History",
      goal: "Keep decisions",
      requestId: "create-history",
    });
    const projectId: string = project.id;
    let revision: number = project.revision;
    const write = async (tool: string, args: object, requestId: string) => {
      const out = await result(tool, {
        ...args,
        projectId,
        expectedRevision: revision,
        requestId,
      });
      assert.equal(out.revision, ++revision);
      return out;
    };
    const first = await write(
      "task_upsert",
      { title: "Prerequisite", status: "todo" },
      "first-task",
    );
    const dependent = await write(
      "task_upsert",
      { title: "Dependent", status: "todo", dependencyTaskId: first.id },
      "second-task",
    );
    const archiveCall = {
      projectId,
      expectedRevision: revision,
      requestId: "blocked-archive",
      taskId: first.id,
      archived: true,
    };
    assert.deepEqual(await result("task_archive", archiveCall), {
      error: "conflict",
    });
    assert.deepEqual(await result("task_archive", archiveCall, other), {
      error: "not_found",
    });
    assert.equal(
      (await call("task_archive", archiveCall, readonly)).result.isError,
      true,
    );
    const archiveArgs = {
      projectId,
      expectedRevision: revision,
      requestId: "archive-second",
      taskId: dependent.id,
      archived: true,
    };
    const archived = await result("task_archive", archiveArgs);
    assert.equal(archived.revision, ++revision);
    assert.deepEqual(await result("task_archive", archiveArgs), archived);
    assert.equal(
      (await result("project_context", { projectId })).openTaskCount,
      1,
    );
    assert.deepEqual(
      (
        await result("task_list", { projectId, state: "archived" }, readonly)
      ).tasks.map((row: { id: string }) => row.id),
      [dependent.id],
    );
    assert.deepEqual(
      await result("task_upsert", {
        ...archiveArgs,
        expectedRevision: revision,
        requestId: "edit-archived",
        title: "Changed",
        status: "done",
        archived: undefined,
      }),
      { error: "conflict" },
    );
    await write(
      "task_archive",
      { taskId: first.id, archived: true },
      "archive-first",
    );
    assert.deepEqual(
      await result("task_archive", {
        projectId,
        expectedRevision: revision,
        requestId: "restore-too-early",
        taskId: dependent.id,
        archived: false,
      }),
      { error: "conflict" },
    );
    await write(
      "task_archive",
      { taskId: first.id, archived: false },
      "restore-first",
    );
    await write(
      "task_archive",
      { taskId: dependent.id, archived: false },
      "restore-second",
    );
    const restored = await result("project_context", { projectId }, readonly);
    assert.equal(restored.openTaskCount, 2);
    assert.equal(
      restored.tasks.find((row: { id: string }) => row.id === dependent.id)
        .dependencyTaskId,
      first.id,
    );
    for (let i = 0; i < 26; i++)
      await write(
        "task_upsert",
        { title: "Done " + i, status: "done" },
        "done-" + i,
      );
    const page = await result(
      "task_list",
      { projectId, status: "done" },
      readonly,
    );
    assert.equal(page.tasks.length, 25);
    const rest = await result(
      "task_list",
      { projectId, status: "done", cursor: page.nextCursor },
      readonly,
    );
    assert.equal(rest.tasks.length, 1);
    assert.equal(rest.nextCursor, null);
    assert.equal(
      new Set([...page.tasks, ...rest.tasks].map((row) => row.id)).size,
      26,
    );
    for (let i = 1; i <= 6; i++)
      await write(
        "checkpoint_save",
        {
          summary: "Checkpoint " + i,
          nextStep: "Step " + i,
          decisions: ["Decision " + i],
          blockers: ["Blocker " + i],
        },
        "checkpoint-" + i,
      );
    await write(
      "task_archive",
      { taskId: dependent.id, archived: true },
      "archive-again",
    );
    assert.deepEqual(await result("task_list", { projectId }, other), {
      error: "not_found",
    });
    assert.deepEqual(await result("checkpoint_list", { projectId }, other), {
      error: "not_found",
    });
    const readGuide = await result("help", { goal: "plan" }, readonly);
    assert.ok(
      readGuide.tools.some((x: { name: string }) => x.name === "task_list"),
    );
    assert.ok(
      !readGuide.tools.some((x: { name: string }) => x.name === "task_archive"),
    );
    assert.ok(
      (await result("help", { goal: "resume" }, readonly)).tools.some(
        (x: { name: string }) => x.name === "checkpoint_list",
      ),
    );
    assert.equal(
      (await result("help", { tool: "task_archive" })).tool.name,
      "task_archive",
    );
    await hub.close();
    live = false;
    hub = await start(dbPath);
    live = true;
    const history = await result("checkpoint_list", { projectId }, readonly);
    assert.deepEqual(
      history.checkpoints.map((row: { summary: string }) => row.summary),
      [
        "Checkpoint 6",
        "Checkpoint 5",
        "Checkpoint 4",
        "Checkpoint 3",
        "Checkpoint 2",
      ],
    );
    const older = await result(
      "checkpoint_list",
      { projectId, cursor: history.nextCursor },
      readonly,
    );
    assert.equal(older.nextCursor, null);
    assert.deepEqual(older.checkpoints[0].decisions, ["Decision 1"]);
    assert.deepEqual(older.checkpoints[0].blockers, ["Blocker 1"]);
    const latest = await result("project_context", { projectId }, readonly);
    assert.equal(latest.checkpoint.id, history.checkpoints[0].id);
    assert.equal(latest.openTaskCount, 1);
    const afterRestart = await result(
      "task_list",
      { projectId, state: "archived" },
      readonly,
    );
    assert.equal(afterRestart.tasks[0].id, dependent.id);
    assert.equal(afterRestart.tasks[0].status, "todo");
  } finally {
    if (live) await hub.close();
  }
});

test("project MCP tools require scopes and ownership, and retain the saved project after reopen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "projects.sqlite");
  const owner = await token("a", read, write);
  const readOnly = await token("a", read);
  const other = await token("b", read, write);
  const input = {
    name: "نمونه",
    goal: "ادامه بعد از راه‌اندازی دوباره",
    requestId: "create-a",
  };
  let id = "";
  const first = await start(path);
  try {
    assert.deepEqual((await first.metadata()).scopes_supported, [
      "mcp:status:read",
      read,
      write,
    ]);
    const visible = await first.request(readOnly, "tools/list");
    const names = visible.result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    assert.ok(names.includes("project_context"));
    assert.ok(!names.includes("project_create"));
    const denied = await first.request(readOnly, "tools/call", {
      name: "project_create",
      arguments: input,
    });
    assert.ok(denied.error || denied.result?.isError);
    const created = await first.request(owner, "tools/call", {
      name: "project_create",
      arguments: input,
    });
    assert.notEqual(created.result?.isError, true);
    id = created.result.structuredContent.project.id;
    assert.ok(id);
    const listed = await first.request(owner, "tools/call", {
      name: "project_list",
      arguments: { query: input.name },
    });
    assert.equal(listed.result.structuredContent.projects[0].id, id);
    const args = {
      projectId: id,
      title: "First task",
      status: "todo",
      expectedRevision: 1,
      requestId: "task-a",
    };
    const callTask = (bearer: string, value: object) =>
      first.request(bearer, "tools/call", {
        name: "task_upsert",
        arguments: value,
      });
    const forbidden = await callTask(other, args);
    assert.deepEqual(forbidden.result.structuredContent, {
      error: "not_found",
    });
    const ended = await callTask(readOnly, args);
    assert.ok(ended.error || ended.result?.isError);
    const task = await callTask(owner, args);
    assert.equal(task.result.structuredContent.revision, 2);
    assert.deepEqual(
      (await callTask(owner, args)).result.structuredContent,
      task.result.structuredContent,
    );
    const taskId = task.result.structuredContent.id;
    assert.deepEqual(
      (await callTask(owner, { ...args, title: "different" })).result
        .structuredContent,
      { error: "conflict" },
    );
    const [left, right] = await Promise.all([
      callTask(owner, {
        ...args,
        title: "Second task",
        expectedRevision: 2,
        requestId: "task-b",
        dependencyTaskId: taskId,
      }),
      callTask(owner, {
        ...args,
        title: "Should not overwrite",
        taskId,
        expectedRevision: 2,
        requestId: "task-c",
      }),
    ]);
    const results = [
      left.result.structuredContent,
      right.result.structuredContent,
    ];
    assert.equal(results.filter((v) => v.error === "conflict").length, 1);
    assert.equal(results.filter((v) => v.revision === 3).length, 1);
    const now = await first.request(owner, "tools/call", {
      name: "project_context",
      arguments: { projectId: id },
    });
    if (now.result.structuredContent.tasks.length === 1) {
      const second = await callTask(owner, {
        ...args,
        title: "Second task",
        expectedRevision: 3,
        requestId: "task-reconcile",
        dependencyTaskId: taskId,
      });
      assert.equal(second.result.structuredContent.revision, 4);
    }
    const current = await first.request(owner, "tools/call", {
      name: "project_context",
      arguments: { projectId: id },
    });
    const checkpoint = {
      projectId: id,
      expectedRevision: current.result.structuredContent.project.revision,
      requestId: "checkpoint-a",
      summary: "Milestone one",
      nextStep: "Continue the second task",
      decisions: ["Keep the same plan"],
    };
    const save = await first.request(owner, "tools/call", {
      name: "checkpoint_save",
      arguments: checkpoint,
    });
    assert.ok(save.result.structuredContent.id);
    assert.deepEqual(
      (
        await first.request(owner, "tools/call", {
          name: "checkpoint_save",
          arguments: checkpoint,
        })
      ).result.structuredContent,
      save.result.structuredContent,
    );
    const rename = {
      projectId: id,
      expectedRevision: save.result.structuredContent.revision,
      requestId: "rename-fixture",
      name: "پروژه یک",
    };
    const callRename = (bearer: string, input: object) =>
      first.request(bearer, "tools/call", {
        name: "project_rename",
        arguments: input,
      });
    const readOnlyDenied = await callRename(readOnly, rename);
    assert.ok(readOnlyDenied.error || readOnlyDenied.result?.isError);
    assert.deepEqual(
      (await callRename(other, rename)).result.structuredContent,
      { error: "not_found" },
    );
    assert.deepEqual(
      (await callRename(owner, { ...rename, expectedRevision: 1 })).result
        .structuredContent,
      { error: "conflict" },
    );
    const renamed = (await callRename(owner, rename)).result.structuredContent;
    assert.equal(renamed.id, id);
    assert.equal(renamed.revision, rename.expectedRevision + 1);
    assert.deepEqual(
      (await callRename(owner, rename)).result.structuredContent,
      renamed,
    );
    assert.deepEqual(
      (await callRename(owner, { ...rename, name: "پروژه دو" })).result
        .structuredContent,
      { error: "conflict" },
    );
    const listRenamed = await first.request(owner, "tools/call", {
      name: "project_list",
      arguments: { query: rename.name },
    });
    assert.equal(listRenamed.result.structuredContent.projects[0].id, id);
  } finally {
    await first.close();
  }
  const second = await start(path);
  try {
    const saved = await second.request(readOnly, "tools/call", {
      name: "project_context",
      arguments: { projectId: id },
    });
    assert.equal(saved.result.structuredContent.project.goal, input.goal);
    assert.equal(saved.result.structuredContent.project.name, "پروژه یک");
    assert.equal(saved.result.structuredContent.openTaskCount, 2);
    assert.equal(
      saved.result.structuredContent.checkpoint.nextStep,
      "Continue the second task",
    );
    assert.deepEqual(saved.result.structuredContent.checkpoint.decisions, [
      "Keep the same plan",
    ]);
    const hiddenList = await second.request(other, "tools/call", {
      name: "project_list",
      arguments: {},
    });
    assert.deepEqual(hiddenList.result.structuredContent.projects, []);
    const hidden = await second.request(other, "tools/call", {
      name: "project_context",
      arguments: { projectId: id },
    });
    assert.equal(hidden.result.isError, true);
    assert.deepEqual(hidden.result.structuredContent, { error: "not_found" });
    const retry = await second.request(owner, "tools/call", {
      name: "project_create",
      arguments: input,
    });
    assert.equal(retry.result.structuredContent.project.id, id);
  } finally {
    await second.close();
  }
});

test("ambiguous HooshiX titles return choices without opening a project", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-ambiguous-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await start(join(dir, "projects.sqlite"));
  try {
    const owner = await token("a", read, write);
    const other = await token("b", read, write);
    const call = (name: string, value: object, bearer = owner) =>
      hub.request(bearer, "tools/call", { name, arguments: value });
    const create = (name: string, requestId: string, bearer = owner) =>
      call(
        "project_create",
        { name, requestId, goal: "private fixture detail" },
        bearer,
      );
    const first = await create("تست حافظهٔ هوشیکس", "first");
    const id = first.result.structuredContent.project.id;
    const second = await create("تست حافظهٔ هوشیکس - نمونهٔ دوم", "second");
    await create("تست حافظهٔ حساب دیگر", "other", other);
    const init = await hub.request(owner, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.match(init.result.instructions, /reports ambiguity, ask the user/);
    const byName = (projectName: string) =>
      call("project_context", { projectName });
    const ambiguity = (await byName("تست حافظه")).result;
    assert.equal(ambiguity.isError, true);
    assert.deepEqual(ambiguity.structuredContent, {
      error: "ambiguous_project",
      choices: [
        { id, name: "تست حافظهٔ هوشیکس", devices: [] },
        {
          id: second.result.structuredContent.project.id,
          name: "تست حافظهٔ هوشیکس - نمونهٔ دوم",
          devices: [],
        },
      ].sort((a, b) => a.id.localeCompare(b.id)),
      moreMatches: false,
    });
    assert.equal(
      (await call("project_list", { query: "تست حافظه" })).result
        .structuredContent.matchStatus,
      "ambiguous",
    );
    assert.equal(
      (await byName("تست حافظهٔ هوشیکس")).result.structuredContent.project.id,
      id,
    );
    assert.deepEqual((await byName("چتر آبی ۷۴۱")).result.structuredContent, {
      error: "not_found",
    });
    const duplicate = await create("تست حافظهٔ هوشیکس", "duplicate-exact");
    const duplicateId = duplicate.result.structuredContent.project.id;
    // Device identifiers are hexadecimal hashes rendered in a GUID shape.
    const windows = "04856e93-a1d1-4c1e-00f4-01b06f042629";
    const linux = "6672795f-210e-d765-071d-47f0cc58fffa";
    for (const [projectId, deviceBindingId] of [
      [id, linux],
      [duplicateId, windows],
    ]) {
      assert.ok(
        await hub.store.workspaces.bind(
          "a",
          {
            projectId,
            deviceBindingId: deviceBindingId!,
            folderGrantId: randomUUID(),
          },
          "execute",
        ),
      );
    }
    const selected = (
      await call("project_context", {
        projectName: "تست حافظهٔ هوشیکس",
        device_id: windows,
      })
    ).result.structuredContent;
    assert.equal(selected.project.id, duplicateId);
    assert.deepEqual(selected.devices, [
      { device_id: windows, linked: true, createdHere: false },
    ]);
    const narrowed = (await call("project_list", { device_id: linux })).result
      .structuredContent.projects;
    assert.deepEqual(
      narrowed.map(({ id }: { id: string }) => id),
      [id],
    );
    assert.deepEqual(
      (await call("project_context", { projectId: id, device_id: windows }))
        .result.structuredContent,
      { error: "not_found" },
    );
    assert.equal(
      (await byName("تست حافظهٔ هوشیکس")).result.structuredContent.choices
        .length,
      2,
    );
  } finally {
    await hub.close();
  }
});

test("project memories support scoped CRUD, replay, and durable readback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-memories-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "projects.sqlite");
  const owner = await token("a", read, write);
  const readonly = await token("a", read);
  const other = await token("b", read, write);
  const open = await start(dbPath);
  let projectId = "",
    memoryId = "";
  try {
    const call = (name: string, value: object, bearer = owner) =>
      open.request(bearer, "tools/call", { name, arguments: value });
    const createProject = (name: string) =>
      call("project_create", { name, goal: "Fixture", requestId: name });
    projectId = (await createProject("First")).result.structuredContent.project
      .id;
    const second = (await createProject("Second")).result.structuredContent
      .project.id;
    const input = {
      projectId,
      title: "Preference",
      content: "Store a short note",
      expectedRevision: 1,
      requestId: "note-first",
    };
    const denied = await call("project_memory_create", input, readonly);
    assert.ok(denied.error || denied.result?.isError);
    const created = (await call("project_memory_create", input)).result
      .structuredContent;
    assert.equal(created.revision, 2);
    memoryId = created.id;
    assert.ok(memoryId);
    assert.deepEqual(
      (await call("project_memory_create", input)).result.structuredContent,
      created,
    );
    assert.deepEqual(
      (await call("project_memory_create", { ...input, content: "different" }))
        .result.structuredContent,
      { error: "conflict" },
    );
    assert.deepEqual(
      (await call("project_memory_get", { projectId, memoryId }, other)).result
        .structuredContent,
      { error: "not_found" },
    );
    assert.deepEqual(
      (await call("project_memory_get", { projectId: second, memoryId })).result
        .structuredContent,
      { error: "not_found" },
    );
    const listed = (await call("project_memory_list", { projectId }, readonly))
      .result.structuredContent;
    assert.equal(listed.memories[0].id, memoryId);
    assert.equal(listed.memories[0].title, input.title);
    assert.ok(!("content" in listed.memories[0]));
    assert.equal(listed.nextCursor, null);
    const emptyUpdate = (
      await call("project_memory_update", {
        projectId,
        memoryId,
        expectedRevision: 2,
        requestId: "empty-update",
      })
    ).result;
    assert.equal(emptyUpdate.isError, true);
    assert.deepEqual(emptyUpdate.structuredContent, { error: "invalid_input" });
    const updated = (
      await call("project_memory_update", {
        projectId,
        memoryId,
        content: "Updated note",
        expectedRevision: 2,
        requestId: "update",
      })
    ).result.structuredContent;
    assert.equal(updated.revision, 3);
  } finally {
    await open.close();
  }
  const reopened = await start(dbPath);
  try {
    const call = (name: string, value: object, bearer = owner) =>
      reopened.request(bearer, "tools/call", { name, arguments: value });
    const got = (
      await call("project_memory_get", { projectId, memoryId }, readonly)
    ).result.structuredContent.memory;
    assert.equal(got.title, "Preference");
    assert.equal(got.content, "Updated note");
    const input = {
      projectId,
      memoryId,
      expectedRevision: 3,
      requestId: "delete",
    };
    assert.deepEqual(
      (await call("project_memory_delete", input, other)).result
        .structuredContent,
      { error: "not_found" },
    );
    const removed = (await call("project_memory_delete", input)).result
      .structuredContent;
    assert.equal(removed.id, memoryId);
    assert.equal(removed.revision, 4);
    assert.deepEqual(
      (await call("project_memory_delete", input)).result.structuredContent,
      removed,
    );
    assert.deepEqual(
      (await call("project_memory_get", { projectId, memoryId })).result
        .structuredContent,
      { error: "not_found" },
    );
    assert.deepEqual(
      (await call("project_memory_list", { projectId })).result
        .structuredContent.memories,
      [],
    );
  } finally {
    await reopened.close();
  }
});

test("help matches the MCP tool list and explains only the allowed inputs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-help-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await start(join(dir, "projects.sqlite"));
  try {
    const owner = await token("a", read, write);
    const readonly = await token("a", read);
    const call = (bearer: string, args: object) =>
      hub.request(bearer, "tools/call", { name: "help", arguments: args });
    for (const bearer of [owner, readonly]) {
      const actual = (await hub.request(bearer, "tools/list")).result.tools;
      const result = (await call(bearer, {})).result.structuredContent;
      assert.deepEqual(
        result.tools.map((x: { name: string }) => x.name),
        actual.map((x: { name: string }) => x.name),
      );
      assert.ok(
        result.tools.every((t: { inputSchema?: unknown }) => t.inputSchema),
      );
    }
    const overview = (await call(owner, {})).result.structuredContent;
    const options = overview.goals;
    const modeRules = overview.rules.join(" ");
    assert.match(modeRules, /Select Project Folder/);
    assert.match(
      modeRules,
      /Plan to decide what to do.*Design to decide how to do it/,
    );
    assert.match(
      modeRules,
      /Plan and Design.*do not grant access.*Execute.*approved folder/,
    );
    assert.deepEqual(
      options.map((x: { goal: string }) => x.goal),
      ["create", "resume", "plan", "memory", "files", "commands"],
    );
    const memoryGuide = (await call(readonly, { goal: "memory" })).result
      .structuredContent;
    assert.equal(memoryGuide.workflow.goal, "memory");
    assert.equal(memoryGuide.workflow.available, true);
    assert.ok(
      memoryGuide.tools.some(
        (x: { name: string }) => x.name === "project_memory_get",
      ),
    );
    assert.ok(
      !memoryGuide.tools.some(
        (x: { name: string }) => x.name === "project_memory_create",
      ),
    );
    assert.ok(
      !JSON.stringify(memoryGuide.workflow.steps).includes(
        "project_memory_delete",
      ),
    );
    const noFiles = (await call(owner, { goal: "files" })).result
      .structuredContent;
    assert.equal(noFiles.workflow.available, false);
    assert.deepEqual(noFiles.tools, []);
    const mixed = (await call(owner, { goal: "plan", tool: "task_upsert" }))
      .result;
    assert.equal(mixed.isError, true);
    assert.deepEqual(mixed.structuredContent, { error: "invalid_input" });
    const answer = (await call(owner, { tool: "project_memory_update" })).result
      .structuredContent.tool;
    assert.equal(answer.name, "project_memory_update");
    assert.ok(answer.inputSchema.required.includes("memoryId"));
    assert.ok(answer.inputSchema.required.includes("expectedRevision"));
    assert.ok(!answer.inputSchema.required.includes("content"));
    assert.equal(answer.inputSchema.properties.content.type, "string");
    const alternatives = [{ required: ["title"] }, { required: ["content"] }];
    assert.deepEqual(answer.inputSchema.anyOf, alternatives);
    const listed = (await hub.request(owner, "tools/list")).result.tools;
    assert.deepEqual(
      listed.find((x: { name: string }) => x.name === answer.name).inputSchema
        .anyOf,
      alternatives,
    );
    const planning = (await call(owner, { goal: "plan" })).result
      .structuredContent;
    assert.match(
      JSON.stringify(planning.workflow),
      /task deletion is not supported/,
    );
    assert.match(
      JSON.stringify(planning.workflow),
      /old record is not edited or deleted/,
    );
    assert.equal(
      answer.examples[0].content,
      "Write reports in both languages.",
    );
    const hidden = (await call(readonly, { tool: "project_memory_delete" }))
      .result;
    assert.equal(hidden.isError, true);
    assert.deepEqual(hidden.structuredContent, { error: "tool_not_available" });
  } finally {
    await hub.close();
  }
});

test("project lifecycle hides archived records, revokes grants, and deletes only confirmed owned projects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-lifecycle-"));
  const path = join(dir, "projects.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await start(path);
  const owner = await token("a", read, write);
  const reader = await token("a", read);
  const other = await token("b", read, write);
  const request = (name: string, args: object, bearer = owner) =>
    hub.request(bearer, "tools/call", { name, arguments: args });
  const result = async (name: string, args: object, bearer = owner) =>
    (await request(name, args, bearer)).result?.structuredContent;
  let deletedArgs!: {
    projectId: string;
    expectedRevision: number;
    requestId: string;
    confirmName?: string;
  };
  let deleteReceipt: unknown;
  const create = {
    name: "Original fixture",
    goal: "Retained on archive",
    requestId: "lifecycle-create",
  };
  try {
    const {
      project: { id: projectId },
    } = await result("project_create", create);
    const {
      project: { id: siblingId },
    } = await result(
      "project_create",
      {
        ...create,
        name: "Other owner",
        requestId: "same-request-different-owner",
      },
      other,
    );
    const names = (await hub.request(reader, "tools/list")).result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    assert.ok(
      !names.includes("project_archive") && !names.includes("project_delete"),
    );
    const ownerTools = (await hub.request(owner, "tools/list")).result.tools;
    assert.equal(
      ownerTools.find(
        (tool: { name: string }) => tool.name === "project_delete",
      ).annotations.destructiveHint,
      true,
    );
    assert.equal(
      (await result("help", { tool: "project_archive" })).tool.name,
      "project_archive",
    );

    const params = (expectedRevision: number, requestId: string) => ({
      projectId,
      expectedRevision,
      requestId,
    });
    const archive = (
      expectedRevision: number,
      requestId: string,
      archived: boolean,
    ) => ({ ...params(expectedRevision, requestId), archived });
    const del = (expectedRevision: number, name: string) => ({
      ...params(expectedRevision, "lifecycle-delete"),
      confirmName: name,
    });
    const workspaceStore = await openProjectStore(path);
    t.after(async () => await workspaceStore.close());
    const workspace = {
      projectId,
      deviceBindingId: "00000000-0000-4000-8000-000000000001",
      folderGrantId: "00000000-0000-4000-8000-000000000002",
    };
    assert.equal(
      await workspaceStore.workspaces.bind("a", workspace, "execute"),
      true,
    );
    assert.equal(
      await workspaceStore.workspaces.canExecute("a", workspace),
      true,
    );
    assert.deepEqual(await result("project_delete", del(1, create.name)), {
      error: "archive_required",
    });
    assert.deepEqual(
      await result("project_archive", archive(1, "archive", true), other),
      { error: "not_found" },
    );

    assert.equal(
      (
        await result("project_rename", {
          ...params(1, "rename-private"),
          name: "Archive fixture",
        })
      ).revision,
      2,
    );
    assert.equal(
      (
        await result("task_upsert", {
          ...params(2, "task-private"),
          title: "Private task",
          status: "done",
        })
      ).revision,
      3,
    );
    assert.equal(
      (
        await result("checkpoint_save", {
          ...params(3, "checkpoint-private"),
          summary: "Private checkpoint",
          nextStep: "Review",
        })
      ).revision,
      4,
    );
    assert.equal(
      (
        await result("project_memory_create", {
          ...params(4, "memory-private"),
          title: "Private note",
          content: "Body",
        })
      ).revision,
      5,
    );
    const first = await result("project_archive", archive(5, "archive", true));
    assert.equal(first.revision, 6);
    assert.deepEqual(
      await result("project_archive", archive(5, "archive", true)),
      first,
    );
    assert.equal(
      await workspaceStore.workspaces.canExecute("a", workspace),
      false,
    );
    assert.equal(
      await workspaceStore.workspaces.bind("a", workspace, "execute"),
      false,
    );
    assert.deepEqual((await result("project_list", {}, reader)).projects, []);
    assert.deepEqual(
      (
        await result("project_list", { state: "archived" }, reader)
      ).projects.map((p: { id: string }) => p.id),
      [projectId],
    );
    assert.deepEqual(
      await result(
        "project_context",
        { projectName: "Archive fixture" },
        reader,
      ),
      { error: "not_found" },
    );
    assert.equal(
      typeof (await result("project_context", { projectId }, reader)).project
        .archivedAt,
      "number",
    );
    assert.deepEqual(
      await result("project_rename", {
        ...params(6, "blocked-rename"),
        name: "Blocked",
      }),
      { error: "project_archived" },
    );
    assert.deepEqual(
      await result("project_delete", del(6, "archive fixture")),
      { error: "name_mismatch" },
    );
    assert.deepEqual(
      await result("project_delete", del(5, "Archive fixture")),
      { error: "conflict" },
    );

    assert.equal(
      (await result("project_archive", archive(6, "restore", false))).revision,
      7,
    );
    assert.equal(
      (await result("project_context", { projectId }, reader)).project
        .archivedAt,
      undefined,
    );
    assert.equal(
      await workspaceStore.workspaces.canExecute("a", workspace),
      false,
    );
    assert.equal(
      (await result("project_memory_list", { projectId }, reader)).memories
        .length,
      1,
    );
    assert.equal(
      (await result("project_archive", archive(7, "archive-again", true)))
        .revision,
      8,
    );
    deletedArgs = params(8, "lifecycle-delete");
    assert.deepEqual(await result("project_delete", deletedArgs, other), {
      error: "not_found",
    });
    deleteReceipt = await result("project_delete", deletedArgs);
    assert.equal((deleteReceipt as { revision: number }).revision, 9);
    assert.deepEqual(await result("project_context", { projectId }, reader), {
      error: "not_found",
    });
    assert.deepEqual(await result("project_create", create), {
      error: "conflict",
    });
    assert.equal(
      (await result("project_context", { projectId: siblingId }, other)).project
        .id,
      siblingId,
    );
    assert.deepEqual(
      (await result("project_list", { state: "all" }, reader)).projects,
      [],
    );
  } finally {
    await hub.close();
  }
  const db = new (await import("node:sqlite")).DatabaseSync(path, {
    readOnly: true,
  });
  try {
    assert.equal(
      db
        .prepare("SELECT count(*) n FROM project_mutations WHERE owner='a'")
        .get()?.n,
      0,
    );
    for (const table of [
      "project_tasks",
      "project_checkpoints",
      "project_memories",
      "project_archive",
    ])
      assert.equal(
        db.prepare("SELECT count(*) n FROM " + table + " WHERE owner='a'").get()
          ?.n,
        0,
      );
  } finally {
    db.close();
  }
  const restarted = await start(path);
  try {
    const replay = await restarted.request(owner, "tools/call", {
      name: "project_delete",
      arguments: deletedArgs,
    });
    assert.deepEqual(replay.result.structuredContent, deleteReceipt);
    const modified = await restarted.request(owner, "tools/call", {
      name: "project_delete",
      arguments: { ...deletedArgs, confirmName: "Changed" },
    });
    assert.deepEqual(modified.result.structuredContent, { error: "conflict" });
  } finally {
    await restarted.close();
  }
});

test("project overview and search work through read-scoped MCP without a device", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-insights-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = await start(join(dir, "projects.sqlite"));
  const owner = await token("a", read, write);
  const reader = await token("a", read);
  const other = await token("b", read);
  const unscoped = await token("a");
  const result = async (name: string, args: object, bearer = owner) =>
    (await hub.request(bearer, "tools/call", { name, arguments: args })).result
      ?.structuredContent;
  try {
    const {
      project: { id: projectId },
    } = await result("project_create", {
      name: "Desktop-free project",
      goal: "Track release decisions",
      requestId: "insights-create",
    });
    await result("checkpoint_save", {
      projectId,
      expectedRevision: 1,
      requestId: "insights-checkpoint",
      summary: "Deployment stays unchanged",
      blockers: ["Review is pending"],
      nextStep: "Review rollout",
    });
    await result("project_memory_create", {
      projectId,
      expectedRevision: 2,
      requestId: "insights-memory",
      title: "Deployment note",
      content: "Use the staging hostname.",
    });

    const toolNames = ["project_overview", "project_search"];
    const listNames = async (bearer: string): Promise<string[]> =>
      (await hub.request(bearer, "tools/list")).result.tools.map(
        (tool: { name: string }) => tool.name,
      );
    const visible = await listNames(reader);
    const hidden = await listNames(unscoped);
    for (const name of toolNames) {
      assert.ok(visible.includes(name));
      assert.ok(!hidden.includes(name));
      assert.equal(
        (await result("help", { tool: name }, reader)).tool.name,
        name,
      );
    }
    const resumeGuide = await result("help", { goal: "resume" }, reader);
    assert.ok(
      resumeGuide.tools.some(
        (tool: { name: string }) => tool.name === "project_overview",
      ),
    );
    assert.ok(
      resumeGuide.tools.some(
        (tool: { name: string }) => tool.name === "project_search",
      ),
    );
    const overview = await result("project_overview", {}, reader);
    assert.deepEqual(
      overview.projects.map((p: { id: string }) => p.id),
      [projectId],
    );
    assert.equal(overview.projects[0].checkpoint.nextStep, "Review rollout");
    assert.deepEqual(overview.projects[0].checkpoint.blockers, [
      "Review is pending",
    ]);
    assert.deepEqual(
      (await result("project_overview", {}, other)).projects,
      [],
    );

    const query = { projectId, query: "deployment" };
    const matches = await result("project_search", query, reader);
    assert.equal(matches.hits.length, 2);
    assert.equal(
      (await result("project_search", { ...query, source: "memory" }, reader))
        .hits.length,
      1,
    );
    assert.deepEqual(await result("project_search", query, other), {
      error: "not_found",
    });
  } finally {
    await hub.close();
  }
});

test("ChatGPT creates a project on one owned device without granting a local folder", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-mcp-device-create-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const linux = "11111111-1111-4111-8111-111111111111";
  const windows = "22222222-2222-4222-8222-222222222222";
  const otherDevice = "33333333-3333-4333-8333-333333333333";
  const owned = { a: [linux, windows], b: [otherDevice] } as Record<
    string,
    string[]
  >;
  const hub = await start(join(dir, "projects.sqlite"), {
    localOrigin: () => undefined,
    statusCredential: () => undefined,
    projectScopedFiles: false,
    listDevices: (owner) =>
      (owned[owner] ?? []).map((id) => ({
        name: id === linux ? "Quantum" : "Other",
        state: "offline",
        device_id: publicDeviceId(id),
      })),
    resolveDeviceBindingId: (owner, selector) =>
      (owned[owner] ?? []).find((id) => publicDeviceId(id) === selector),
  });
  const a = await token("a", read, write);
  const b = await token("b", read, write);
  const call = async (name: string, args: object, bearer = a) =>
    (await hub.request(bearer, "tools/call", { name, arguments: args })).result
      .structuredContent;
  try {
    const input = {
      name: "Targeted project",
      goal: "Fixture only",
      requestId: "target-device",
      device_id: publicDeviceId(linux),
    };
    const { project } = await call("project_create", input);
    assert.ok(project.id);
    assert.equal((await call("project_create", input)).project.id, project.id);
    assert.deepEqual(
      await call("project_create", {
        ...input,
        device_id: publicDeviceId(windows),
      }),
      { error: "conflict" },
    );
    assert.deepEqual(
      await call("project_create", {
        ...input,
        requestId: "unknown",
        device_id: publicDeviceId(otherDevice),
      }),
      { error: "device_not_found" },
    );
    assert.deepEqual(
      await call("project_create", { ...input, requestId: "other" }, b),
      { error: "device_not_found" },
    );
    const target = await call("project_list", {
      device_id: publicDeviceId(linux),
    });
    assert.equal(target.projects.length, 1);
    assert.deepEqual(target.projects[0].devices, [
      {
        device_id: publicDeviceId(linux),
        name: "Quantum",
        state: "offline",
        createdHere: true,
        linked: false,
      },
    ]);
    assert.deepEqual(
      (await call("project_list", { device_id: publicDeviceId(windows) }))
        .projects,
      [],
    );
    const extList = await hub.store.list(
      "a",
      undefined,
      undefined,
      "active",
      linux,
    );
    assert.ok(
      extList.kind === "ok" &&
        extList.projects.some((x) => x.id === project.id),
    );
    assert.deepEqual(await hub.store.workspaces.list("a", project.id), []);
  } finally {
    await hub.close();
  }
});
