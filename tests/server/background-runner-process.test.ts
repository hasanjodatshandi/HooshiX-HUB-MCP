import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const fixture = fileURLToPath(
  new URL("./background-runner-process-fixture.ts", import.meta.url),
);

type Message = {
  kind: string;
  port?: number;
  claimed?: boolean;
  progress?: number;
  token?: string;
  otherToken?: string;
  job?: { jobId: string; status: string };
};

async function receive(child: ChildProcess, send?: string): Promise<Message> {
  const controller = new AbortController();
  const result = once(child, "message", { signal: controller.signal });
  try {
    if (send) child.send(send);
    const [message] = await Promise.race([
      result,
      sleep(5000, undefined, { signal: controller.signal, ref: false }).then(
        () => {
          throw new Error("Timed out waiting for fixture child.");
        },
      ),
    ]);
    return message as Message;
  } finally {
    controller.abort();
  }
}

test(
  "authenticated MCP submission survives the client and experimental hub exit without starting twice",
  { timeout: 20000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hooshix-runner-mcp-"));
    const db = join(dir, "demo.sqlite");
    const children: { process: ChildProcess; exit: Promise<unknown[]> }[] = [];
    t.after(async () => {
      for (const child of children) {
        if (
          child.process.exitCode === null &&
          child.process.signalCode === null
        )
          child.process.kill("SIGKILL");
      }
      await Promise.all(children.map(({ exit }) => exit));
      rmSync(dir, { recursive: true, force: true });
    });
    const start = (role: string, port = "") => {
      const process = fork(fixture, [role, db, port], { execArgv: [] });
      const child = { process, exit: once(process, "exit") };
      children.push(child);
      return child;
    };
    const rpc = async (
      target: Message,
      method: string,
      params: object,
      bearer = target.token,
    ) => {
      assert.ok(target.port && bearer);
      const reply = await fetch("http://127.0.0.1:" + target.port + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(reply.status, 200);
      return (await reply.json()).result;
    };
    const call = (
      target: Message,
      name: string,
      args: object,
      bearer?: string,
    ) => rpc(target, "tools/call", { name, arguments: args }, bearer);
    const hub = start("hub");
    const ready = await receive(hub.process);
    assert.equal(ready.kind, "ready");
    const tools = await rpc(ready, "tools/list", {});
    assert.ok(
      tools.tools.some(
        (x: { name: string }) => x.name === "start_background_job",
      ),
    );
    const denied = await call(ready, "start_background_job", {
      operation: "not_registered",
      input: {},
    });
    assert.equal(denied.isError, true);
    assert.equal(denied.content[0].text, "operation_not_available");

    const client = start("client", String(ready.port));
    const submitted = await receive(client.process, ready.token);
    assert.equal(submitted.kind, "submitted");
    assert.deepEqual(await client.exit, [0, null]);
    assert.equal(submitted.job?.status, "queued");
    const args = { jobId: submitted.job?.jobId };
    assert.ok(args.jobId);

    const worker = start("worker");
    assert.deepEqual(await receive(worker.process), {
      kind: "claim",
      claimed: true,
    });
    const ongoing = (await call(ready, "background_job_result", args))
      .structuredContent;
    assert.equal(ongoing.status, "running");
    assert.equal(ongoing.progress, 25);
    assert.equal(ongoing.worker, worker.process.pid);
    assert.equal((await call(ready, "help", {})).isError, undefined);

    hub.process.kill("SIGKILL");
    await hub.exit;
    assert.deepEqual(await receive(worker.process, "advance"), {
      kind: "progress",
      progress: 75,
    });

    const restarted = start("hub");
    const readyAgain = await receive(restarted.process);
    assert.equal(readyAgain.kind, "ready");
    const recovered = (await call(readyAgain, "background_job_result", args))
      .structuredContent;
    assert.equal(recovered.progress, 75);
    assert.equal(recovered.output, "Sample checkpoint");
    assert.equal(recovered.worker, ongoing.worker);
    assert.equal(recovered.jobId, args.jobId);
    assert.equal(recovered.starts, 1);
    const forbidden = await call(
      readyAgain,
      "background_job_result",
      args,
      readyAgain.otherToken,
    );
    assert.equal(forbidden.isError, true);
    assert.equal(forbidden.content[0].text, "job_not_found");
    const retry = await call(readyAgain, "start_background_job", {
      operation: "fixture_progress",
      input: {},
    });
    assert.equal(retry.structuredContent.jobId, recovered.jobId);

    const duplicate = start("worker");
    assert.deepEqual(await receive(duplicate.process), {
      kind: "claim",
      claimed: false,
    });
    assert.equal((await call(readyAgain, "help", {})).isError, undefined);
    assert.deepEqual(await receive(worker.process, "finish"), {
      kind: "finished",
    });
    const complete = (await call(readyAgain, "background_job_result", args))
      .structuredContent;
    assert.equal(complete.status, "complete");
    assert.equal(complete.progress, 100);
    assert.equal(complete.output, "Sample complete");
    assert.equal(complete.starts, 1);
  },
);
