import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverApprovedProject } from "../../out/extension/project-discovery.cjs";
import { parseDiscoveryInput } from "../../out/shared/project-discovery-rules.cjs";

test("discovery is read-only, scoped, paginated, binary-safe, and accepts Persian UTF-8", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "hooshix-discovery-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(await realpath(temp), "root");
  const outside = join(await realpath(temp), "outside");
  await Promise.all([mkdir(root), mkdir(outside)]);
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules"));
  await writeFile(join(outside, "outside.txt"), "جست‌وجو");
  const text = "اول\r\nجست‌وجو و عبارت a+b\r\nسوم";
  await writeFile(join(root, "src", "نمونه.ts"), text);
  await writeFile(join(root, "secret.txt"), "جست‌وجو");
  await writeFile(join(root, ".env"), "جست‌وجو");
  await writeFile(join(root, "src", "binary.txt"), Buffer.from([0, 0, 0, 0]));
  await writeFile(join(root, "node_modules", "dependency.ts"), "جست‌وجو");
  await symlink(
    outside,
    join(root, "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  for (let i = 0; i < 22; i++)
    await writeFile(
      join(root, "fixture-" + String(i).padStart(2, "0") + ".ts"),
      "data",
    );
  const input = parseDiscoveryInput({
    mode: "find",
    path: ".",
    depth: 2,
    query: "*.ts",
  })!;
  const found = await discoverApprovedProject(root, input, "grant-a");
  assert.ok("entries" in found);
  assert.equal(found.entries.length, 20);
  assert.ok(found.nextCursor);
  const next = await discoverApprovedProject(
    root,
    { ...input, cursor: found.nextCursor },
    "grant-a",
  );
  assert.ok("entries" in next);
  assert.equal(next.entries.length, 3);
  assert.ok(
    next.entries.some(
      (item) =>
        item.path === "src/نمونه.ts" && item.size === Buffer.byteLength(text),
    ),
  );
  assert.deepEqual(
    await discoverApprovedProject(
      root,
      { ...input, cursor: found.nextCursor },
      "grant-b",
    ),
    { error: "invalid_cursor" },
  );
  assert.deepEqual(
    await discoverApprovedProject(
      root,
      { ...input, cursor: found.nextCursor, query: "*" },
      "grant-a",
    ),
    { error: "invalid_cursor" },
  );
  const result = await discoverApprovedProject(
    root,
    { mode: "search", path: ".", depth: 2, query: "جست‌وجو" },
    "grant-a",
  );
  assert.ok("entries" in result);
  assert.deepEqual(result.entries, [
    {
      path: "src/نمونه.ts",
      kind: "file",
      line: 2,
      excerpt: "جست‌وجو و عبارت a+b",
    },
  ]);
  assert.ok(result.skipped >= 1);
  const literal = await discoverApprovedProject(
    root,
    { mode: "search", path: "src", depth: 1, query: "a+b" },
    "grant-a",
  );
  assert.ok("entries" in literal);
  assert.equal(literal.entries.length, 1);
  const tree = await discoverApprovedProject(
    root,
    { mode: "tree", path: ".", depth: 1 },
    "grant-a",
  );
  assert.ok("entries" in tree);
  assert.ok(
    !tree.entries.some(
      (entry) =>
        entry.path.includes("/") ||
        /secret|linked|node_modules/.test(entry.path),
    ),
  );
  assert.deepEqual(
    await discoverApprovedProject(
      root,
      { mode: "tree", path: "../outside", depth: 1 },
      "grant-a",
    ),
    { error: "invalid_input" },
  );
  assert.deepEqual(
    await discoverApprovedProject(
      root,
      { mode: "tree", path: "linked", depth: 1 },
      "grant-a",
    ),
    { error: "directory_unavailable" },
  );
  assert.deepEqual((await readdir(join(root, "src"))).sort(), [
    "binary.txt",
    "نمونه.ts",
  ]);
  assert.equal(await readFile(join(root, "src", "نمونه.ts"), "utf8"), text);
  assert.equal(await readFile(join(outside, "outside.txt"), "utf8"), "جست‌وجو");
});

test("code search reads past 32 KiB and handles chunk boundaries", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "hooshix-discovery-large-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "large.txt"),
    "a".repeat(75_000) + "\nنشانگر after boundary",
  );
  await writeFile(
    join(root, "utf8.custom"),
    "a".repeat(32_767) + "نشانگر crosses a chunk",
  );
  await writeFile(
    join(root, "crlf"),
    "a".repeat(32_767) + "\r\nنشانگر after CRLF",
  );
  await writeFile(join(root, "blocked.exe"), "نشانگر");
  const result = await discoverApprovedProject(
    root,
    { mode: "search", path: ".", depth: 1, query: "نشانگر" },
    "grant",
  );
  assert.ok("entries" in result);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.entries.map((x) => [x.path, x.line]).sort(), [
    ["crlf", 2],
    ["large.txt", 2],
    ["utf8.custom", 1],
  ]);
  assert.ok(result.entries.every((x) => x.excerpt?.includes("نشانگر")));
});
