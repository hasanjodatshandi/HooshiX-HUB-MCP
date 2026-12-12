import {
  createRunnerFileExecutor,
  runnerWorkFolderBinding,
  resolveRunnerWorkFolder,
} from "../runner-file-executor.cjs";
import type { DeviceJob } from "../device-job-handlers.cjs";
import { runTerminalCommand } from "../terminal.cjs";
import { parseTerminalRequest, terminalJobName } from "./terminal-protocol.cjs";

type Connection = { origin: string; credential: string };

export function createRunnerDeviceWorker(
  connection: () => Connection | undefined,
  storage: string,
  kind: "terminal" | "files",
) {
  let work: Promise<void> | undefined;
  let executing = false;
  let nextPoll = 0;
  let nextHeartbeat = 0;
  let laneIndex = 0;
  const lanes = ["terminal", "patch", "path"] as const;
  let result:
    | {
        connection: Connection;
        body: Record<string, unknown>;
        expiresAt: number;
      }
    | undefined;

  function send(
    { origin, credential }: Connection,
    path: string,
    body?: object,
    heartbeat = false,
    lane = "terminal",
  ) {
    return fetch(new URL(path, origin), {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + credential,
        "x-hooshix-executor": "runner-v1",
        ...(kind === "files" ? { "x-hooshix-runner-files": "project-v1" } : {}),
        ...(kind === "files"
          ? {
              "x-hooshix-runner-work-folder":
                runnerWorkFolderBinding(storage) ?? "",
            }
          : {}),
        ...(lane === "path" ? { "x-hooshix-job-lane": "path-v1" } : {}),
        ...(heartbeat ? { "x-hooshix-runner-heartbeat": "1" } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(6000),
    });
  }

  async function report() {
    if (!result) return;
    if (Date.now() >= result.expiresAt) {
      result = undefined;
      return;
    }
    const response = await send(result.connection, "/jobs/result", result.body);
    // A lost response can be retried by ID. The command itself is never retried.
    if (response.ok || response.status === 401 || response.status === 404)
      result = undefined;
    await response.body?.cancel();
  }

  async function cycle(accepting: boolean) {
    if (result) {
      await report();
      return;
    }
    const identity = connection();
    if (!accepting || !identity) return;
    const lane =
      kind === "files" ? lanes[laneIndex++ % lanes.length] : "terminal";
    const response = await send(
      identity,
      lane === "terminal" ? "/jobs/next" : "/jobs/patch-next",
      undefined,
      false,
      lane,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const reply = (await response.json()) as {
      job?: { id?: unknown; operation?: { name?: unknown; input?: unknown } };
      deviceBindingId?: string;
    };
    const job = reply.job;
    if (typeof job?.id !== "string" || typeof job.operation?.name !== "string")
      return;
    const claimed: DeviceJob = {
      id: job.id,
      operation: { name: job.operation.name, input: job.operation.input },
    };
    executing = true;
    try {
      let outcome: Record<string, unknown>;
      if (claimed.operation.name === terminalJobName) {
        const request = parseTerminalRequest(claimed.operation.input);
        const work = await resolveRunnerWorkFolder(
          storage,
          reply.deviceBindingId,
        );
        outcome = request
          ? await runTerminalCommand(request, {
              nonInteractiveSudo: true,
              defaultCwd: work?.root,
            })
          : { error: "invalid_input" };
      } else {
        const execute = createRunnerFileExecutor(storage, () => {
          const latest = connection();
          return (
            latest?.credential === identity.credential &&
            latest.origin === identity.origin
          );
        });
        outcome = (await execute(claimed, reply.deviceBindingId))?.result ?? {
          error: "project_execution_required",
        };
      }
      result = {
        connection: identity,
        body: { id: job.id, ...outcome },
        expiresAt: Date.now() + 8_000,
      };
      await report();
    } finally {
      executing = false;
    }
  }

  return {
    active: () => Number(executing || !!result),
    tick(accepting: boolean) {
      if (accepting && executing && Date.now() >= nextHeartbeat) {
        const identity = connection();
        nextHeartbeat = Date.now() + 8000;
        if (identity)
          void send(identity, "/jobs/next", undefined, true)
            .then((response) => response.body?.cancel())
            .catch(() => undefined);
      }
      if (work || Date.now() < nextPoll || (!accepting && !result)) return;
      work = cycle(accepting)
        .catch(() => undefined)
        .finally(() => {
          nextPoll = Date.now() + 1500;
          work = undefined;
        });
    },
    async drain() {
      await work;
    },
  };
}
