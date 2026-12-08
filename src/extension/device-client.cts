import { LARGE_FILE_IO_TIMEOUT_MS } from "./write-file-rules.cjs";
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

export function createDeviceClient(origin: string, identityIssuer: string) {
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
  ) {
    const timeout = new AbortController();
    let timer = setTimeout(
      () =>
        timeout.abort(new DOMException("Request timed out", "TimeoutError")),
      path === "/jobs/next"
        ? 17_000
        : path === "/pair/oauth"
          ? 12_000
          : path === "/project-folders/bind"
            ? 10_000
            : 4_000,
    );
    try {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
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
      if (path === "/jobs/next") {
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
        job?: unknown;
        ok?: unknown;
        projects?: unknown;
        nextCursor?: unknown;
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async pairOAuth(token: string) {
      const deviceKey = randomBytes(32).toString("base64url");
      try {
        const { deviceToken } = await send("/pair/oauth", token, { deviceKey });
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
    async listFolderProjects(token: string, cursor?: string) {
      const page = await send("/project-folders/bind", token, {
        action: "list",
        ...(cursor ? { cursor } : {}),
      });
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
    async nextDeviceJob(token: string, signal: AbortSignal) {
      const { job } = await send("/jobs/next", token, undefined, signal);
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
