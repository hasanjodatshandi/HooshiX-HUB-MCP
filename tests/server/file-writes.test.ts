import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import handlers from "../../out/extension/device-job-handlers.cjs";
import { createHub } from "../../out/server/hub.js";
import { openDeviceJobStore } from "../../out/server/device-job-store.js";
import { createMcpServer } from "../../out/mcp-server.js";

test(
  "MCP writes require scope and feature flag and route only to the enrolled device",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "hooshix-mcp-write-"));
    const dbPath = join(root, "jobs.sqlite");
    const keys = await generateKeyPair("ES256");
    const issuer = "https://issuer.example.test";
    const resource = "https://hub.example.test/mcp";
    const hub = createHub(
      { alice: "fixture-a", bob: "fixture-b" },
      {
        enableFileWrites: true,
        enableFileEdits: true,
        enableFileDeletes: true,
        enableFileListings: true,
        enableTerminal: true,
        jobStore: openDeviceJobStore(dbPath),
        verifyPairToken: async (name) =>
          name === "fixture-a" ? "alice" : name === "fixture-b" ? "bob" : null,
      },
    );
    const origin = await hub.listen();
    const options = {
      issuer,
      resource,
      allowedSubjects: ["alice", "bob"],
      resolveKey: async () => keys.publicKey,
      services: { hub },
    };
    const enabled = createMcpServer({
      ...options,
      enableFileWrites: true,
      enableFileEdits: true,
      enableFileDeletes: true,
      enableFileListings: true,
      enableTerminal: true,
    }).listen(0, "127.0.0.1");
    const disabled = createMcpServer({
      ...options,
      enableFileReads: true,
    }).listen(0, "127.0.0.1");
    try {
      await Promise.all([
        once(enabled, "listening"),
        once(disabled, "listening"),
      ]);
      const address = enabled.address();
      const disabledAddress = disabled.address();
      assert.ok(
        address &&
          typeof address !== "string" &&
          disabledAddress &&
          typeof disabledAddress !== "string",
      );
      const enabledPort = address.port;
      const basic = "mcp:status:read";
      const write = basic + " mcp:files:write";
      const read = basic + " mcp:files:read";
      async function rpc(
        scope: string,
        method: string,
        params = {},
        port = enabledPort,
      ) {
        const token = await new SignJWT({ scope })
          .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
          .setIssuer(issuer)
          .setAudience(resource)
          .setSubject("alice")
          .setIssuedAt()
          .setExpirationTime("2 minutes")
          .sign(keys.privateKey);
        const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal(response.status, 200);
        return await response.json();
      }
      const names = async (scope: string, port = enabledPort) =>
        (await rpc(scope, "tools/list", {}, port)).result.tools.map(
          (t: { name: string }) => t.name,
        );
      assert.deepEqual(await names(read), ["device_status", "help"]);
      assert.deepEqual(await names(write), ["device_status", "write_file", "write_file_transfer", "write_uploaded_file", "help"]);
      assert.deepEqual(await names(write, disabledAddress.port), ["device_status", "help"]);
      const post = (path: string, key: string, body?: object) =>
        fetch(origin + path, {
          method: "POST",
          headers: {
            authorization: "Bearer " + key,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      async function enroll(key: string) {
        const response = await post("/pair/oauth", key);
        assert.equal(response.status, 200);
        const { deviceToken } = await response.json();
        assert.equal((await post("/poll", deviceToken)).status, 200);
        return deviceToken as string;
      }
      const alice = await enroll("fixture-a");
      const bob = await enroll("fixture-b");
      const input = {
        path: "README.md",
        text: "متن آزمایشی که نباید در SQLite ذخیره شود",
      };
      const pending = rpc(write, "tools/call", {
        name: "write_file",
        arguments: input,
      });
      const { job } = await (await post("/jobs/next", alice)).json();
      assert.deepEqual(job.operation, { name: "write_file", input });
      const journal = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(
          journal
            .prepare("SELECT input FROM device_jobs WHERE id=?")
            .get(job.id)?.input,
          "{}",
        );
      } finally {
        journal.close();
      }
      assert.equal(
        (
          await post("/jobs/result", bob, {
            id: job.id,
            created: true,
            bytesWritten: Buffer.byteLength(input.text),
          })
        ).status,
        404,
      );
      const execution = await handlers.executeDeviceJob(job, {
        workFolder: root,
        canWrite: () => true,
        log() {},
      });
      assert.ok(execution);
      assert.equal(
        (await post("/jobs/result", alice, { id: job.id, ...execution.result }))
          .status,
        200,
      );
      assert.deepEqual((await pending).result.structuredContent, {
        created: true,
        bytesWritten: Buffer.byteLength(input.text),
      });
      assert.equal(await readFile(join(root, input.path), "utf8"), input.text);
      const edit = basic + " mcp:files:edit";
      assert.deepEqual(await names(edit), ["device_status", "edit_file", "help"]);
      assert.deepEqual(await names(edit, disabledAddress.port), ["device_status", "help"]);
      const insertion = {
        path: input.path,
        text: "!",
        position: { at: "position", line: 1, column: 1 },
      };
      const pendingEdit = rpc(edit, "tools/call", {
        name: "edit_file",
        arguments: insertion,
      });
      const { job: editJob } = await (await post("/jobs/next", alice)).json();
      assert.deepEqual(editJob.operation, {
        name: "edit_file",
        input: insertion,
      });
      const editJournal = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(
          editJournal
            .prepare("SELECT input FROM device_jobs WHERE id=?")
            .get(editJob.id)?.input,
          "{}",
        );
      } finally {
        editJournal.close();
      }
      assert.equal(
        (
          await post("/jobs/result", bob, {
            id: editJob.id,
            edited: true,
            bytesInserted: 1,
          })
        ).status,
        404,
      );
      const edited = await handlers.executeDeviceJob(editJob, {
        workFolder: root,
        canWrite: () => true,
        log() {},
      });
      assert.ok(edited);
      assert.equal(
        (
          await post("/jobs/result", alice, {
            id: editJob.id,
            ...edited.result,
          })
        ).status,
        200,
      );
      assert.deepEqual((await pendingEdit).result.structuredContent, {
        edited: true,
        bytesInserted: 1,
      });
      assert.equal(
        await readFile(join(root, input.path), "utf8"),
        "!" + input.text,
      );
      async function checkEdit(
        position: object,
        text: string,
        result: { edited: true; bytesInserted: number } | { error: string },
        expected: string,
      ) {
        const args = { path: "position-demo.txt", text, position };
        const pending = rpc(edit, "tools/call", {
          name: "edit_file",
          arguments: args,
        });
        const { job } = await (await post("/jobs/next", alice)).json();
        assert.deepEqual(job.operation, { name: "edit_file", input: args });
        const execution = await handlers.executeDeviceJob(job, {
          workFolder: root,
          canWrite: () => true,
          log() {},
        });
        assert.ok(execution);
        assert.deepEqual(execution.result, result);
        assert.equal(
          (
            await post("/jobs/result", alice, {
              id: job.id,
              ...execution.result,
            })
          ).status,
          200,
        );
        const response = (await pending).result;
        if ("error" in result) {
          assert.equal(response.isError, true);
          assert.equal(response.content[0].text, result.error);
        } else {
          assert.deepEqual(response.structuredContent, result);
        }
        assert.equal(await readFile(join(root, args.path), "utf8"), expected);
      }
      await writeFile(join(root, "position-demo.txt"), "alpha\r\nbeta\r\n");
      await checkEdit(
        { at: "start" },
        "!",
        { edited: true, bytesInserted: 1 },
        "!alpha\r\nbeta\r\n",
      );
      await checkEdit(
        { at: "end" },
        "END",
        { edited: true, bytesInserted: 3 },
        "!alpha\r\nbeta\r\nEND",
      );
      const finalText = "!alpha\r\nbXeta\r\nEND";
      await checkEdit(
        { at: "position", line: 2, column: 2 },
        "X",
        { edited: true, bytesInserted: 1 },
        finalText,
      );
      await checkEdit(
        { at: "position", line: 5, column: 1 },
        "?",
        { error: "invalid_position" },
        finalText,
      );

      const del = basic + " mcp:files:delete";
      assert.deepEqual(await names(del), ["device_status", "delete_file", "help"]);
      assert.deepEqual(await names(del, disabledAddress.port), ["device_status", "help"]);
      const fixture = "delete-fixture.txt";
      await writeFile(join(root, fixture), "temporary fixture");
      const pendingDelete = rpc(del, "tools/call", {
        name: "delete_file",
        arguments: { path: fixture },
      });
      const { job: deleteJob } = await (await post("/jobs/next", alice)).json();
      assert.equal(deleteJob.operation.name, "delete_file");
      assert.equal(deleteJob.operation.input.path, fixture);
      assert.ok(deleteJob.operation.input.expiresAt > Date.now());
      assert.equal(
        (await post("/jobs/result", bob, { id: deleteJob.id, deleted: true }))
          .status,
        404,
      );
      const deletion = await handlers.executeDeviceJob(deleteJob, {
        workFolder: root,
        canWrite: () => true,
        log() {},
      });
      assert.ok(deletion);
      assert.deepEqual(deletion.result, { deleted: true });
      assert.equal(
        (
          await post("/jobs/result", alice, {
            id: deleteJob.id,
            ...deletion.result,
          })
        ).status,
        200,
      );
      assert.deepEqual((await pendingDelete).result.structuredContent, {
        deleted: true,
      });
      await assert.rejects(readFile(join(root, fixture)), { code: "ENOENT" });
      const list = basic + " mcp:files:list";
      assert.deepEqual(await names(list), ["device_status", "list_files", "help"]);
      assert.deepEqual(await names(list, disabledAddress.port), ["device_status", "help"]);
      await mkdir(join(root, "docs/sub/child"), { recursive: true });
      await writeFile(
        join(root, "docs/sub/example.txt"),
        "Never included in listing",
      );
      const pendingList = rpc(list, "tools/call", {
        name: "list_files",
        arguments: { path: "docs/sub" },
      });
      const { job: listJob } = await (await post("/jobs/next", alice)).json();
      assert.deepEqual(listJob.operation, {
        name: "list_files",
        input: { path: "docs/sub" },
      });
      const expectedList = {
        entries: [
          { name: "child", kind: "directory" },
          { name: "example.txt", kind: "file" },
        ],
        nextCursor: null,
      };
      assert.equal(
        (await post("/jobs/result", bob, { id: listJob.id, ...expectedList }))
          .status,
        404,
      );
      const listing = await handlers.executeDeviceJob(listJob, {
        workFolder: root,
        canWrite: () => true,
        log() {},
      });
      assert.ok(listing);
      assert.deepEqual(listing.result, expectedList);
      assert.equal(
        (
          await post("/jobs/result", alice, {
            id: listJob.id,
            ...listing.result,
          })
        ).status,
        200,
      );
      assert.deepEqual(
        (await pendingList).result.structuredContent,
        expectedList,
      );
      const terminal = basic + " mcp:terminal:shell";
      assert.deepEqual(await names(terminal), ["device_status", "terminal_execute", "help"]);
      assert.deepEqual(await names(terminal, disabledAddress.port), ["device_status", "help"]);
      assert.equal((await rpc(terminal, "tools/call", {
        name: "terminal_shell_command", arguments: {cmd: "pwd"},
      })).result.isError, true);
      const listed = (await rpc(terminal, "tools/list")).result.tools.find((t: {name: string}) => t.name === "terminal_execute");
      assert.deepEqual(Object.keys(listed.inputSchema.properties).sort(), ["command", "cwd", "mode", "operation", "projectId"]);
      assert.deepEqual(listed.inputSchema.required, ["mode"]);
      assert.equal((await rpc(terminal, "tools/call", {name:"terminal_execute",arguments:{mode:"host",command:"printf fixture"}})).result.content[0].text,"invalid_input");
      const deniedProject = await rpc(terminal,"tools/call",{name:"terminal_execute",arguments:{mode:"project",projectId:"00000000-0000-0000-0000-000000000000",command:"printf fixture"}});
      assert.equal(deniedProject.result.content[0].text,"project_read_scope_required");
      const noClient = await rpc(terminal, "tools/call", {name:"terminal_execute",arguments:{mode:"isolated",command:"printf fixture"}});
      assert.equal(noClient.result.content[0].text,"terminal_client_not_ready");
      const legacy = post("/jobs/next",alice);
      const nextTerminal = fetch(origin+"/jobs/next",{method:"POST",headers:{authorization:"Bearer "+alice,"x-hooshix-job-lane":"terminal-v2"}});
      await new Promise(resolve=>setTimeout(resolve,30));
      const pendingTerminal = rpc(terminal, "tools/call", {
        name: "terminal_execute", arguments: {mode: "isolated", command: "printf fixture"},
      });
      const {job: terminalJob} = await (await nextTerminal).json();
      assert.equal(terminalJob.operation.name, "terminal_reviewed_v2");
      assert.deepEqual(terminalJob.operation.input.request, {mode:"isolated",command:"printf fixture"});
      let approvals = 0;
      const declined = await handlers.executeDeviceJob(terminalJob, {
        workFolder:undefined, terminalEnabled:true, canWrite:()=>true,log(){}, async approveTerminal(task) {
          assert.match(task,/Temporary isolated/); assert.match(task,/printf fixture/); approvals++; return false;
        },
      });
      assert.equal(approvals, 1);
      assert.deepEqual(declined?.result, {error:"approval_denied"});
      assert.equal((await post("/jobs/result",alice,{id:terminalJob.id,...declined!.result})).status,200);
      assert.equal((await pendingTerminal).result.content[0].text,"approval_denied");
      assert.equal((await (await legacy).json()).job,null);
      const transfer = (args: object) =>
        rpc(write, "tools/call", {
          name: "write_file_transfer",
          arguments: args,
        });
      const chunks = ["a".repeat(4096), "متن"];
      const total = chunks.reduce((n, text) => n + Buffer.byteLength(text), 0);
      const start = await transfer({
        action: "begin",
        path: "transfer.md",
        total_bytes: total,
      });
      const id = start.result.structuredContent.transfer_id as string;
      let offset = 0;
      for (const text of chunks) {
        const appended = await transfer({
          action: "append",
          transfer_id: id,
          text,
          offset,
        });
        offset += Buffer.byteLength(text);
        assert.equal(appended.result.structuredContent.next_offset, offset);
      }
      const finish = transfer({ action: "finish", transfer_id: id });
      async function executeTransfer(
        pending: Promise<{ result: { structuredContent: unknown } }>,
        file: string,
        text: string,
      ) {
        const { job } = await (await post("/jobs/next", alice)).json();
        assert.equal(job.operation.name, "write_transferred_file");
        const source = file === "attachment.md" ? "upload" : "transfer";
        assert.equal(job.operation.input.source, source);
        const logs: string[] = [];
        const execution = await handlers.executeDeviceJob(job, {
          workFolder: root,
          canWrite: () => true,
          log: (line) => logs.push(line),
        });
        assert.ok(execution);
        assert.equal(
          (
            await post("/jobs/result", alice, {
              id: job.id,
              ...execution.result,
            })
          ).status,
          200,
        );
        execution.delivery("sent");
        const tool =
          source === "upload" ? "write_uploaded_file" : "write_file_transfer";
        assert.ok(logs.every((line) => line.includes(" " + tool + " ")));
        assert.match(logs[2]!, /Result accepted by the hub/);
        assert.deepEqual((await pending).result.structuredContent, {
          created: true,
          bytesWritten: Buffer.byteLength(text),
        });
        assert.equal(await readFile(join(root, file), "utf8"), text);
      }
      await executeTransfer(finish, "transfer.md", chunks.join(""));

      const originalFetch = globalThis.fetch;
      const uploadUrl =
        "https://files.oaiusercontent.com/fixture?temporary=example";
      try {
        globalThis.fetch = (input, init) =>
          input.toString() === uploadUrl
            ? Promise.resolve(new Response("متن ضمیمه"))
            : originalFetch(input, init);
        const upload = rpc(write, "tools/call", {
          name: "write_uploaded_file",
          arguments: {
            path: "attachment.md",
            file: { download_url: uploadUrl, file_id: "file_fixture" },
          },
        });
        await executeTransfer(upload, "attachment.md", "متن ضمیمه");
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      for (const server of [enabled, disabled]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await hub.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);
