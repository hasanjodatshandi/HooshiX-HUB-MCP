import { hostname } from "node:os";
import { LARGE_FILE_IO_TIMEOUT_MS } from "../shared/write-file-rules.cjs";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export class DeviceRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs = 0,
  ) {
    super("Preview request rejected: " + status);
  }
}

const itemId = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isItemId = (value: unknown): value is string =>
  typeof value === "string" && itemId.test(value);
function parseMemoryHeader(value: unknown): { id: string; title: string } {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    !isItemId(value.id) ||
    !("title" in value) ||
    typeof value.title !== "string" ||
    value.title.length < 1 ||
    value.title.length > 240
  )
    throw new Error("Invalid project memory.");
  return { id: value.id, title: value.title };
}

export function createDeviceClient(
  origin: string,
  identityIssuer: string,
  getInstallationId?: () => Promise<string>,
) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== origin ||
    new URL(identityIssuer).origin !== origin
  )
    throw new Error("Unexpected hub origin");

  async function send(
    path: string,
    token: string,
    body?: object,
    abort?: AbortSignal,
    lane: boolean | "patch" | "path" = false,
  ) {
    const timeout = new AbortController();
    let timer = setTimeout(
      () =>
        timeout.abort(new DOMException("Request timed out", "TimeoutError")),
      path === "/jobs/next" || path === "/jobs/patch-next"
        ? 17_000
        : path === "/pair/oauth"
          ? 12_000
          : path === "/project-folders/bind"
            ? 10_000
            : path === "/jobs/result"
              ? 15_000
              : 4_000,
    );
    try {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          ...(lane === true
            ? { "x-hooshix-job-lane": "terminal-v2" }
            : lane === "path"
              ? { "x-hooshix-job-lane": "path-v1" }
              : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.any([timeout.signal, ...(abort ? [abort] : [])]),
      });
      if (!response.ok) {
        // The hub sends Retry-After as a number of seconds.
        const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
        const retryAfterMs =
          response.status === 429 && /^\d+$/.test(retryAfter)
            ? Math.min(Number(retryAfter) * 1_000, 2_147_483_647)
            : 0;
        throw new DeviceRequestError(response.status, retryAfterMs);
      }
      if (path === "/jobs/next" || path === "/jobs/patch-next") {
        // The long poll still has its original header deadline; only the body can be large.
        clearTimeout(timer);
        timer = setTimeout(
          () =>
            timeout.abort(
              new DOMException("Job download timed out", "TimeoutError"),
            ),
          LARGE_FILE_IO_TIMEOUT_MS,
        );
      }
      return (await response.json()) as {
        deviceToken?: unknown;
        token?: unknown;
        job?: unknown;
        ok?: unknown;
        projects?: unknown;
        memories?: unknown;
        jobs?: unknown;
        nextBeforeJobId?: unknown;
        memory?: unknown;
        revision?: unknown;
        id?: unknown;
        nextCursor?: unknown;
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async enrollBackgroundRunner(deviceKey: string) {
      const { token } = await send("/runner/enroll", deviceKey);
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
        throw new DeviceRequestError(502);
      return token;
    },
    async pairOAuth(token: string) {
      const deviceKey = randomBytes(32).toString("base64url");
      const installationId = await getInstallationId?.();
      try {
        const { deviceToken } = await send("/pair/oauth", token, {
          deviceKey,
          deviceName: hostname().slice(0, 120) || "VS Code",
          ...(installationId ? { installationId } : {}),
        });
        if (deviceToken !== deviceKey)
          throw new Error("Device registration response did not match.");
        return deviceKey;
      } catch (error) {
        // Do not replay the one-time token; just check whether enrollment succeeded.
        if (
          !(error instanceof Error && error.name === "TimeoutError") &&
          !(error instanceof TypeError)
        )
          throw error;
        for (const ms of [350, 750, 1500]) {
          await delay(ms);
          try {
            await send("/poll", deviceKey);
            return deviceKey;
          } catch {
            /* Enrollment cannot be confirmed yet. */
          }
        }
        throw error;
      }
    },
    async listFolderProjects(
      token: string,
      cursor?: string,
      signal?: AbortSignal,
      scope?: "device",
    ) {
      const page = await send(
        "/project-folders/bind",
        token,
        {
          action: "list",
          ...(scope ? { scope } : {}),
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
      if (
        !page ||
        !Array.isArray(page.projects) ||
        page.projects.length > 25 ||
        (page.nextCursor !== null &&
          (typeof page.nextCursor !== "string" || !id.test(page.nextCursor)))
      )
        throw new Error("Invalid project list.");
      const projects: { id: string; name: string }[] = page.projects.map(
        (project: unknown) => {
          if (
            !project ||
            typeof project !== "object" ||
            !("id" in project) ||
            typeof project.id !== "string" ||
            !id.test(project.id) ||
            !("name" in project) ||
            typeof project.name !== "string" ||
            project.name.length < 1 ||
            project.name.length > 240
          )
            throw new Error("Invalid project selection.");
          return { id: project.id, name: project.name };
        },
      );
      if (page.nextCursor !== null && page.nextCursor !== projects.at(-1)?.id)
        throw new Error("Invalid next project page.");
      return { projects, nextCursor: page.nextCursor };
    },
    async listProjectMemories(
      token: string,
      projectId: string,
      cursor?: string,
      signal?: AbortSignal,
    ) {
      const page = await send(
        "/project-folders/bind",
        token,
        {
          action: "list_memories",
          projectId,
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      if (!Array.isArray(page?.memories) || page.memories.length > 25)
        throw new Error("Invalid project memory list.");
      const memories = page.memories.map(parseMemoryHeader);
      if (
        page.nextCursor !== null &&
        (!isItemId(page.nextCursor) ||
          page.nextCursor !== memories.at(-1)?.id ||
          page.nextCursor === cursor)
      )
        throw new Error("Invalid next memory page.");
      return { memories, nextCursor: page.nextCursor };
    },
    async getProjectMemory(
      token: string,
      projectId: string,
      memoryId: string,
      signal?: AbortSignal,
    ) {
      const { memory } = await send(
        "/project-folders/bind",
        token,
        {
          action: "get_memory",
          projectId,
          memoryId,
        },
        signal,
      );
      const header = parseMemoryHeader(memory);
      if (
        header.id !== memoryId ||
        !memory ||
        typeof memory !== "object" ||
        !("content" in memory) ||
        typeof memory.content !== "string" ||
        Buffer.byteLength(memory.content) > 16_384 ||
        !("revision" in memory) ||
        typeof memory.revision !== "number" ||
        !Number.isSafeInteger(memory.revision) ||
        memory.revision < 1
      )
        throw new Error("Invalid project memory content.");
      return { ...header, content: memory.content, revision: memory.revision };
    },
    async updateProjectMemory(
      token: string,
      input: {
        projectId: string;
        memoryId: string;
        expectedRevision: number;
        requestId: string;
        content: string;
      },
      signal?: AbortSignal,
    ) {
      const result = await send(
        "/project-folders/bind",
        token,
        { action: "update_memory", ...input },
        signal,
      );
      if (
        result?.id !== input.memoryId ||
        typeof result.revision !== "number" ||
        result.revision !== input.expectedRevision + 1
      )
        throw new Error("Project memory save was not confirmed.");
      return result.revision;
    },
    sidebarAction(token: string, input: object, signal?: AbortSignal) {
      return send("/project-folders/bind", token, input, signal);
    },
    async bindProjectFolder(
      token: string,
      projectId: string,
      folderGrantId: string,
      mode: "plan" | "design" | "execute",
    ) {
      const binding = { projectId, folderGrantId, mode };
      try {
        if ((await send("/project-folders/bind", token, binding))?.ok === true)
          return;
      } catch (error) {
        if (error instanceof DeviceRequestError && error.status < 500)
          throw error;
      }
      // A lost response may follow a committed binding. Verify it without replaying the write.
      if (
        (
          await send("/project-folders/bind", token, {
            ...binding,
            action: "verify",
          })
        )?.ok !== true
      )
        throw new Error("Project folder confirmation did not match.");
    },
    async poll(token: string) {
      await send("/poll", token);
    },
    async nextDeviceJob(
      token: string,
      signal: AbortSignal,
      lane: boolean | "patch" | "path" = false,
    ) {
      const { job } = await send(
        typeof lane === "string" ? "/jobs/patch-next" : "/jobs/next",
        token,
        undefined,
        signal,
        lane,
      );
      if (
        !job ||
        typeof job !== "object" ||
        !("id" in job) ||
        typeof job.id !== "string" ||
        !("operation" in job)
      )
        return undefined;
      const operation = job.operation;
      if (
        !operation ||
        typeof operation !== "object" ||
        !("name" in operation) ||
        typeof operation.name !== "string" ||
        !("input" in operation)
      )
        return undefined;
      return {
        id: job.id,
        operation: { name: operation.name, input: operation.input },
      };
    },
    finishDeviceJob(
      token: string,
      id: string,
      result: Record<string, unknown>,
      signal: AbortSignal,
    ) {
      return send("/jobs/result", token, { ...result, id }, signal);
    },
    disconnect(token: string) {
      return send("/disconnect", token);
    },
  };
}
