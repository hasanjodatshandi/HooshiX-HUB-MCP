import assert from "node:assert/strict";
import test from "node:test";
import module from "../../out/shared/project-patch-rules.cjs";

test("patch planning matches exactly once and enforces the preview digest", () => {
  const patch = module.parseProjectPatch({
    type: "replace",
    path: "note.txt",
    find: "سلام",
    text: "درود",
  });
  assert.ok(patch);
  const old = "\uFEFFone\r\nسلام\r\nend";
  const plan = module.planProjectPatch(old, patch);
  assert.ok("text" in plan);
  assert.equal(plan.text, "\uFEFFone\r\nدرود\r\nend");
  assert.equal(plan.line, 2);
  assert.deepEqual(module.planProjectPatch(old + "!", patch, plan.before), {
    error: "file_changed",
  });
  assert.deepEqual(module.planProjectPatch("none", patch), {
    error: "no_match",
  });
  assert.deepEqual(module.planProjectPatch("سلام سلام", patch), {
    error: "multiple_matches",
  });
  const overlap = module.parseProjectPatch({
    type: "replace",
    path: "note.txt",
    find: "aa",
    text: "",
  });
  assert.ok(overlap);
  assert.deepEqual(module.planProjectPatch("aaa", overlap), {
    error: "multiple_matches",
  });
});

test("append planning preserves the content and rejects repeated or disallowed paths", () => {
  const a = module.parseProjectPatch({
    type: "append",
    path: "sample.txt",
    at: "start",
    text: "header\n",
  });
  assert.ok(a);
  const plan = module.planProjectPatch("\uFEFFold", a);
  assert.ok("text" in plan);
  assert.equal(plan.text, "\uFEFFheader\nold");
  assert.equal(
    module.parseProjectPatches([a, { ...a, path: "SAMPLE.txt" }]),
    undefined,
  );
  assert.equal(
    module.parseProjectPatch({ ...a, path: "password.txt" }),
    undefined,
  );
  assert.equal(module.parseProjectPatch({ ...a, text: "" }), undefined);
});
