import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openProjectStore } from "../../out/server/project-store.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-search-"));
  const store = openProjectStore(join(dir, "projects.sqlite"), () => 123);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function project(owner: string, name: string) {
    const created = store.create(owner, { name, goal: "Fixture", requestId: name });
    if (created.kind !== "ok") assert.fail("Could not create fixture");
    const projectId = created.project.id;
    let revision = created.project.revision;
    function writeMemory(title: string, content: string) {
      const result = store.memories.create(owner, { projectId, title, content,
        expectedRevision: revision, requestId: projectId + "-note-" + revision });
      if (result.kind !== "ok") assert.fail("Could not create note");
      revision = result.value.revision;
      return result.value.id;
    }
    function writeCheckpoint(checkpoint: { summary: string; nextStep: string; decisions?: string[]; blockers?: string[] }) {
      const result = store.saveCheckpoint(owner, { projectId, ...checkpoint,
        expectedRevision: revision, requestId: projectId + "-checkpoint-" + revision });
      if (result.kind !== "ok") assert.fail("Could not create checkpoint");
      revision = result.value.revision;
      return result.value.id;
    }
    return { projectId, writeMemory, writeCheckpoint, revision: () => store.get(owner, projectId)?.revision };
  }
  return { store, project };
}

test("searches original Persian memory and checkpoint excerpts within exactly one owned project", (t) => {
  const { store, project } = fixture(t);
  const a = project("owner-a", "one");
  const b = project("owner-a", "two");
  const c = project("owner-b", "three");
  const sought = "مي‌رود كابل";
  const note = a.writeMemory("A title", "😀".repeat(300) + sought + "ن".repeat(300));
  const history = a.writeCheckpoint({ summary: "Old planning", nextStep: "Follow up", decisions: [], blockers: [sought] });
  b.writeMemory("Other project", sought);
  c.writeMemory("Other account", sought);
  const snapshot = a.revision();
  const result = store.search("owner-a", { projectId: a.projectId, query: "می رود کابل" });
  if (result.kind !== "ok") assert.fail("Expected search results");
  assert.deepEqual(result.hits.map(({ source, field, id }) => [source, field, id]), [
    ["memory", "content", note], ["checkpoint", "blockers", history],
  ]);
  assert.ok(result.hits.every((hit) => hit.excerpt.includes(sought) && Array.from(hit.excerpt).length <= 240));
  assert.equal(result.nextCursor, null);
  const checkpoints = store.search("owner-a", { projectId: a.projectId, query: "می‌رود کابل", source: "checkpoint" });
  if (checkpoints.kind !== "ok") assert.fail("Expected checkpoint results");
  assert.deepEqual(checkpoints.hits.map(({ id }) => id), [history]);
  assert.deepEqual(store.search("owner-b", { projectId: a.projectId, query: "کابل" }), { kind: "not_found" });
  assert.equal(a.revision(), snapshot);
});

test("search treats wildcard punctuation literally and examines each checkpoint field independently", (t) => {
  const { store, project } = fixture(t);
  const a = project("owner", "one");
  const literal = a.writeMemory("95%_done", "some note");
  a.writeMemory("95xxDone", "some other note");
  a.writeCheckpoint({ summary: "SAMPLE summary", nextStep: "Second Field", decisions: ["decision unique", "split"], blockers: ["words"] });
  for (const [query, field] of [["95%_DONE", "title"], ["sample", "summary"], ["second field", "nextStep"], ["DECISION UNIQUE", "decisions"]]) {
    const result = store.search("owner", { projectId: a.projectId, query: query! });
    if (result.kind !== "ok") assert.fail("Expected search success");
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0]?.field, field);
    if (field === "title") assert.equal(result.hits[0]?.id, literal);
  }
  const missed = store.search("owner", { projectId: a.projectId, query: "split words" });
  assert.deepEqual(missed, { kind: "ok", hits: [], nextCursor: null });
  assert.deepEqual(store.search("owner", { projectId: a.projectId, query: " ‌ " }), { kind: "invalid_input" });
});

test("search uses deterministic keyset pagination and rejects unrelated cursors", (t) => {
  const { store, project } = fixture(t);
  const a = project("owner", "one");
  const b = project("owner", "two");
  const ids = new Set<string>();
  for (let i = 0; i < 10; i++) ids.add(a.writeMemory("keyword", "text"));
  for (let i = 0; i < 3; i++) ids.add(a.writeCheckpoint({ summary: "keyword", nextStep: "finish" }));
  const common = { projectId: a.projectId, query: "keyword" };
  const page = store.search("owner", common);
  if (page.kind !== "ok" || !page.nextCursor) assert.fail("Expected two pages");
  assert.equal(page.hits.length, 10);
  assert.deepEqual(store.search("owner", common), page);
  const next = store.search("owner", { ...common, cursor: page.nextCursor });
  if (next.kind !== "ok") assert.fail("Expected second page");
  assert.equal(next.hits.length, 3);
  assert.deepEqual(new Set([...page.hits, ...next.hits].map((hit) => hit.id)), ids);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(store.search("owner", { ...common, query: "other", cursor: page.nextCursor }), { kind: "invalid_cursor" });
  assert.deepEqual(store.search("owner", { ...common, source: "memory", cursor: page.nextCursor }), { kind: "invalid_cursor" });
  assert.deepEqual(store.search("owner", { ...common, projectId: b.projectId, cursor: page.nextCursor }), { kind: "invalid_cursor" });
  assert.deepEqual(store.search("owner", { ...common, cursor: "malformed" }), { kind: "invalid_cursor" });
});
