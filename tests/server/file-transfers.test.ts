import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import handlers from "../../out/extension/device-job-handlers.cjs";
import {
  approvedChatGptFileUrl,
  createFileTransfers,
  downloadChatGptText,
} from "../../out/server/tools/files/file-transfers.js";

const approved = "https://files.oaiusercontent.com/file-test?temporary=example";

test(
  "2 MiB ordered transfer is authenticated, intact and not published early",
  { skip: process.platform !== "linux" },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooshix-transfer-test-"));
    try {
      const workFolder = await realpath(dir);
      const chunk = "ژ".repeat(2048);
      const expected = chunk.repeat(512);
      const sha = createHash("sha256").update(expected).digest("hex");
      const transfers = createFileTransfers(async (owner, path, text) => {
        assert.equal(owner, "alice");
        const execution = await handlers.executeDeviceJob(
          {
            id: "fixture",
            operation: {
              name: "write_transferred_file",
              input: { path, text },
            },
          },
          { workFolder, canWrite: () => true, log() {} },
        );
        assert.ok(execution);
        assert.equal(execution.result.created, true);
        return { created: true, bytesWritten: Buffer.byteLength(text) };
      });
      const init = transfers.begin("alice", "demo.txt", 2 * 1024 * 1024, sha);
      assert.ok("transfer_id" in init);
      const id = init.transfer_id;
      assert.deepEqual(transfers.append("bob", id, 0, "x"), {
        error: "transfer_unavailable",
      });
      assert.deepEqual(transfers.append("alice", id, 4096, chunk), {
        error: "invalid_chunk",
        next_offset: 0,
      });
      for (let i = 0; i < 512; i++)
        assert.deepEqual(transfers.append("alice", id, i * 4096, chunk), {
          next_offset: (i + 1) * 4096,
        });
      assert.deepEqual(transfers.append("alice", id, 0, chunk), {
        next_offset: 2 * 1024 * 1024,
      });
      assert.deepEqual(await readdir(workFolder), []);
      assert.deepEqual(await transfers.finish("alice", id), {
        created: true,
        bytesWritten: 2 * 1024 * 1024,
      });
      assert.equal(
        createHash("sha256")
          .update(await readFile(join(workFolder, "demo.txt")))
          .digest("hex"),
        sha,
      );
      assert.deepEqual(await transfers.finish("alice", id), {
        error: "transfer_unavailable",
      });
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
);

test("incomplete, expired, cancelled or mismatched transfers never reach the device", async () => {
  const transfers = createFileTransfers(
    async () => {
      throw new Error("unexpected write");
    },
    undefined,
    12,
  );
  const a = transfers.begin("alice", "test.txt", 4, "0".repeat(64));
  assert.ok("transfer_id" in a);
  assert.deepEqual(await transfers.finish("alice", a.transfer_id), {
    error: "incomplete_transfer",
    next_offset: 0,
  });
  assert.deepEqual(transfers.append("alice", a.transfer_id, 0, "text"), {
    next_offset: 4,
  });
  assert.deepEqual(await transfers.finish("alice", a.transfer_id), {
    error: "hash_mismatch",
  });
  const b = transfers.begin("alice", "test.txt", 4);
  assert.ok("transfer_id" in b);
  assert.deepEqual(transfers.cancel("alice", b.transfer_id), {
    cancelled: true,
  });
  const c = transfers.begin("alice", "test.txt", 4);
  assert.ok("transfer_id" in c);
  await sleep(30);
  assert.deepEqual(await transfers.finish("alice", c.transfer_id), {
    error: "transfer_unavailable",
  });
});

test("uploaded file download is restricted and rejects malformed or oversized responses", async () => {
  for (const url of [
    "http://files.oaiusercontent.com/file",
    "https://127.0.0.1/",
    "https://files.oaiusercontent.com.example.test/",
    "https://x@files.oaiusercontent.com/",
    "https://files.oaiusercontent.com:444/",
  ])
    assert.equal(approvedChatGptFileUrl(url), undefined);
  const download = (url: string) =>
    downloadChatGptText(url, async (_input, options) => {
      assert.equal(options?.redirect, "error");
      assert.equal(options?.credentials, "omit");
      return new Response("متن بارگذاری شده");
    });
  const transfers = createFileTransfers(async (owner, path, text) => {
    assert.equal(owner, "alice");
    assert.equal(path, "upload.md");
    assert.equal(text, "متن بارگذاری شده");
    return { created: true, bytesWritten: Buffer.byteLength(text) };
  }, download);
  assert.deepEqual(
    await transfers.writeUpload("alice", "upload.md", approved),
    { created: true, bytesWritten: Buffer.byteLength("متن بارگذاری شده") },
  );
  assert.equal(
    await downloadChatGptText(
      approved,
      async () => new Response(Uint8Array.of(0xff)),
    ),
    undefined,
  );
  assert.equal(
    await downloadChatGptText(
      approved,
      async () => new Response(new Uint8Array(100 * 1024 * 1024 + 1)),
    ),
    undefined,
  );
});

test("the 100 MiB boundary is accepted and shares a bounded reservation budget", async () => {
  const max = 100 * 1024 * 1024;
  const transfers = createFileTransfers(async () => {
    throw new Error("unexpected write");
  });
  const a = transfers.begin("alice", "max.txt", max);
  assert.ok("transfer_id" in a);
  assert.deepEqual(transfers.begin("bob", "large.txt", 30 * 1024 * 1024), {
    error: "transfer_unavailable",
  });
  assert.deepEqual(transfers.begin("bob", "too-large.txt", max + 1), {
    error: "invalid_input",
  });
  assert.deepEqual(transfers.cancel("alice", a.transfer_id), {
    cancelled: true,
  });
  const b = transfers.begin("bob", "max.txt", max);
  assert.ok("transfer_id" in b);
  assert.deepEqual(transfers.cancel("bob", b.transfer_id), { cancelled: true });

  const block = new Uint8Array(64 * 1024).fill(97);
  let emitted = 0;
  const text = await downloadChatGptText(
    approved,
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (emitted === max) {
              controller.close();
              return;
            }
            controller.enqueue(block);
            emitted += block.length;
          },
        }),
        { headers: { "content-length": String(max) } },
      ),
  );
  assert.equal(text?.length, max);
  assert.equal(text?.slice(0, 3) + text?.slice(-3), "aaaaaa");
  if (process.platform === "linux") {
    const dir = await mkdtemp(join(tmpdir(), "hooshix-max-write-"));
    try {
      const workFolder = await realpath(dir);
      const execution = await handlers.executeDeviceJob(
        {
          id: "fixture-max",
          operation: {
            name: "write_transferred_file",
            input: { path: "max.txt", text },
          },
        },
        { workFolder, canWrite: () => true, log() {} },
      );
      assert.deepEqual(execution?.result, { created: true, bytesWritten: max });
      assert.equal((await stat(join(workFolder, "max.txt"))).size, max);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }
});

test("the observed ChatGPT attachment host is exact, not a wildcard", async () => {
  const alternate = "https://sdmntprnortheu.oaiusercontent.com/example";
  assert.equal(
    approvedChatGptFileUrl(alternate, ["sdmntprnortheu.oaiusercontent.com"])
      ?.href,
    alternate,
  );
  for (const candidate of [
    "https://sdmntprnortheu.oaiusercontent.com.example.test/example",
    "https://other.oaiusercontent.com/example",
    "http://sdmntprnortheu.oaiusercontent.com/example",
    "https://sdmntprnortheu.oaiusercontent.com:444/example",
  ])
    assert.equal(
      approvedChatGptFileUrl(candidate, ["sdmntprnortheu.oaiusercontent.com"]),
      undefined,
    );
  assert.equal(
    await downloadChatGptText(
      alternate,
      async (_url, init) => {
        assert.equal(init?.redirect, "error");
        assert.equal(init?.credentials, "omit");
        return new Response("known attachment text");
      },
      ["sdmntprnortheu.oaiusercontent.com"],
    ),
    "known attachment text",
  );
});

test("custom upload host lists replace defaults and are enforced before download", async () => {
  const hosts = ["cdn-test.oaiusercontent.com"];
  const custom = "https://cdn-test.oaiusercontent.com/a";
  const written: string[] = [];
  let downloads = 0;
  const transfers = createFileTransfers(
    async (_account, _path, text) => {
      written.push(text);
      return { created: true, bytesWritten: Buffer.byteLength(text) };
    },
    async (url) =>
      downloadChatGptText(
        url,
        async () => {
          downloads++;
          return new Response("contents");
        },
        hosts,
      ),
    undefined,
    hosts,
  );
  for (const denied of [approved, "https://other.oaiusercontent.com/a"])
    assert.deepEqual(
      await transfers.writeUpload("alice", "result.txt", denied),
      { error: "invalid_input" },
    );
  assert.equal(downloads, 0);
  assert.deepEqual(await transfers.writeUpload("alice", "result.txt", custom), {
    created: true,
    bytesWritten: 8,
  });
  assert.equal(downloads, 1);
  assert.deepEqual(written, ["contents"]);
});

test("the configured OpenAI root permits only its own namespace over HTTPS", () => {
  const root = ["oaiusercontent.com"];
  for (const host of [
    "oaiusercontent.com",
    "a.oaiusercontent.com",
    "a.b.oaiusercontent.com",
  ])
    assert.equal(
      approvedChatGptFileUrl("https://" + host + "/fixture", root)?.hostname,
      host,
    );
  for (const url of [
    "https://fakeoaiusercontent.com/fixture",
    "https://a.oaiusercontent.com.example.test/fixture",
    "http://a.oaiusercontent.com/fixture",
    "https://someone@a.oaiusercontent.com/fixture",
    "https://a.oaiusercontent.com:444/fixture",
    "https://a.oaiusercontent.com./fixture",
  ])
    assert.equal(approvedChatGptFileUrl(url, root), undefined);
});
