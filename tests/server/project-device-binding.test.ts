import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHub } from "../../out/server/hub.js";
import { openProjectStore } from "../../out/server/project-store.js";

test("only the paired device can bind folders to its own projects without sending local paths", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-bind-http-"));
  const projects = openProjectStore(join(dir, "projects.sqlite"));
  t.after(() => { projects.close(); rmSync(dir, { recursive: true, force: true }); });
  const a = projects.create("account-a", { name: "First", goal: "Fixture", requestId: "a" });
  const b = projects.create("account-a", { name: "Second", goal: "Fixture", requestId: "b" });
  const other = projects.create("account-b", { name: "Other", goal: "Fixture", requestId: "other" });
  if (a.kind !== "ok" || b.kind !== "ok" || other.kind !== "ok") assert.fail("Could not create fixture projects");
  const key = () => randomBytes(32).toString("base64url");
  const hub = createHub({ "account-a": key(), "account-b": key() }, {
    verifyPairToken: async (proof) => proof === "test-pair-a" ? "account-a" : null,
    bindProjectFolder: projects.workspaces.bind,
    confirmProjectFolder: projects.workspaces.confirmsBinding,
  });
  const origin = await hub.listen();
  try {
    const post = (path: string, token: string, body?: object) => fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(2500),
    });
    const first = { projectId: a.project.id, folderGrantId: randomUUID() };
    const second = { projectId: b.project.id, folderGrantId: randomUUID() };
    const bind = (device: string, body: object) => post("/project-folders/bind", device, body);
    assert.equal((await bind(key(), first)).status, 401);
    const device = key();
    assert.equal((await post("/pair/oauth", "test-pair-a", { deviceKey: device })).status, 200);
    assert.equal((await bind(device, { ...first, absolutePath: "/private/local/path" })).status, 400);
    assert.equal((await bind(device, { ...first, projectId: other.project.id })).status, 404);
    assert.deepEqual((await Promise.all([bind(device, first), bind(device, second)])).map((r) => r.status), [200, 200]);
    assert.equal((await bind(device, { ...first, action: "verify" })).status, 200);
    assert.equal((await bind(device, { ...first, action: "verify", mode: "execute" })).status, 404);
    assert.equal((await bind(device, { ...first, action: "verify", folderGrantId: randomUUID() })).status, 404);
    assert.equal((await bind(device, { ...first, action: "verify", projectId: other.project.id })).status, 404);
    const storedA = projects.workspaces.get("account-a", first.projectId);
    const storedB = projects.workspaces.get("account-a", second.projectId);
    assert.ok(storedA && storedB);
    assert.equal(storedA.deviceBindingId, storedB.deviceBindingId);
    assert.equal(storedA.folderGrantId, first.folderGrantId);
    assert.equal(storedB.folderGrantId, second.folderGrantId);
    assert.equal(projects.workspaces.get("account-b", other.project.id), undefined);
    const replacement = key();
    assert.equal((await post("/pair/oauth", "test-pair-a", { deviceKey: replacement })).status, 200);
    assert.equal((await bind(device, first)).status, 401);
    assert.equal((await bind(replacement, { ...first, action: "verify" })).status, 404);
    assert.equal((await bind(device, { ...first, action: "verify" })).status, 401);
    assert.equal((await bind(replacement, first)).status, 200);
    assert.equal((await bind(replacement, { ...first, action: "verify" })).status, 200);
    assert.notEqual(projects.workspaces.get("account-a", first.projectId)?.deviceBindingId, storedA.deviceBindingId);
    assert.deepEqual(projects.workspaces.get("account-a", second.projectId), storedB);
  } finally { await hub.close(); }
});
