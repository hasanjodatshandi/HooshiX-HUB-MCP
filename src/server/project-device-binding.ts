import type { DeviceSidebarActions } from "./device-sidebar-actions.js";
import type { ProjectMemories } from "./projects/application/memories.js";
import type { IncomingMessage } from "node:http";
import { projectDeviceId, type Device } from "./devices/domain.js";
import type {
  ProjectWorkspaceBinding,
  ProjectWorkspaceMode,
} from "./projects/domain.js";

type Reply = (code: number, body: object) => void;
export type BindDeviceProject = (
  account: string,
  binding: ProjectWorkspaceBinding,
  mode: ProjectWorkspaceMode,
) => boolean | Promise<boolean>;
export type ListDeviceProjects = (
  account: string,
  cursor?: string,
  deviceBindingId?: string,
) => Promise<
  | {
      kind: "ok";
      projects: { id: string; name: string }[];
      nextCursor: string | null;
    }
  | { kind: "invalid_input" }
>;

export type DeviceProjectMemories = Pick<ProjectMemories, "list" | "update"> & {
  get: ProjectMemories["getVersioned"];
};

const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string =>
  typeof value === "string" && id.test(value);

export async function bindDeviceProjectFolder(
  request: IncomingMessage,
  reply: Reply,
  device: Device | undefined,
  current: () => boolean,
  bind: BindDeviceProject | undefined,
  confirm?: BindDeviceProject,
  list?: ListDeviceProjects,
  memories?: DeviceProjectMemories,
  sidebar?: DeviceSidebarActions,
) {
  if (!bind) return reply(404, { error: "not_found" });
  if (!device || !current()) return reply(401, { error: "unauthorized" });
  if (!request.headers["content-type"]?.startsWith("application/json"))
    return reply(400, { error: "invalid_input" });
  let input: unknown;
  let size = 0;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      size += chunk.length;
      // JSON can encode one input byte in up to six escaped bytes.
      if (size > (memories || sidebar ? 6 * 16_384 + 512 : 512))
        return reply(400, { error: "invalid_input" });
      chunks.push(chunk);
    }
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return reply(400, { error: "invalid_input" });
  }
  if (
    input &&
    typeof input === "object" &&
    "action" in input &&
    input.action === "update_memory"
  ) {
    const { projectId, memoryId, content, expectedRevision, requestId } =
      input as Record<string, unknown>;
    if (
      !isId(projectId) ||
      !isId(memoryId) ||
      !isId(requestId) ||
      typeof expectedRevision !== "number" ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1 ||
      typeof content !== "string" ||
      !content.trim() ||
      content.includes("\\0") ||
      Buffer.byteLength(content) > 16_384 ||
      Object.keys(input).some(
        (key) =>
          ![
            "action",
            "projectId",
            "memoryId",
            "content",
            "expectedRevision",
            "requestId",
          ].includes(key),
      )
    )
      return reply(400, { error: "invalid_input" });
    if (!current()) return reply(401, { error: "unauthorized" });
    if (!memories) return reply(404, { error: "not_found" });
    try {
      const result = await memories.update(
        device.account,
        {
          projectId,
          memoryId,
          content,
          expectedRevision,
          requestId,
        },
        current,
      );
      if (!current()) return reply(401, { error: "unauthorized" });
      if (result.kind === "ok") return reply(200, result.value);
      return reply(
        result.kind === "conflict"
          ? 409
          : result.kind === "not_found"
            ? 404
            : 400,
        { error: result.kind },
      );
    } catch {
      return reply(503, { error: "project_storage_unavailable" });
    }
  }
  if (
    input &&
    typeof input === "object" &&
    "action" in input &&
    [
      "create_project",
      "rename_project",
      "delete_project",
      "create_memory",
      "delete_memory",
      "list_jobs",
      "delete_job",
    ].includes(String(input.action))
  ) {
    if (!sidebar) return reply(404, { error: "not_found" });
    try {
      const result = await sidebar(
        device.account,
        device.keyHash,
        input,
        current,
      );
      if (!current()) return reply(401, { error: "unauthorized" });
      return reply(
        "error" in result && result.error
          ? result.error === "unauthorized"
            ? 401
            : result.error === "not_found"
              ? 404
              : 409
          : 200,
        result,
      );
    } catch {
      return reply(503, { error: "sidebar_unavailable" });
    }
  }
  if (size > 512) return reply(400, { error: "invalid_input" });
  if (
    input &&
    typeof input === "object" &&
    "action" in input &&
    input.action === "list"
  ) {
    const cursor = "cursor" in input ? input.cursor : undefined;
    const scope = "scope" in input ? input.scope : undefined;
    if (
      Object.keys(input).some(
        (key) => !["action", "cursor", "scope"].includes(key),
      ) ||
      (scope !== undefined && scope !== "device") ||
      (cursor !== undefined && (typeof cursor !== "string" || !id.test(cursor)))
    )
      return reply(400, { error: "invalid_input" });
    if (!current()) return reply(401, { error: "unauthorized" });
    if (!list) return reply(404, { error: "not_found" });
    try {
      // The paired device key determines the owner; never accept an account in the request.
      const page = await list(
        device.account,
        cursor,
        scope === "device" ? projectDeviceId(device.keyHash) : undefined,
      );
      if (page.kind !== "ok") return reply(400, { error: "invalid_input" });
      if (!current()) return reply(401, { error: "unauthorized" });
      return reply(200, {
        projects: page.projects.map(({ id, name }) => ({ id, name })),
        nextCursor: page.nextCursor,
      });
    } catch {
      return reply(503, { error: "project_storage_unavailable" });
    }
  }
  if (
    input &&
    typeof input === "object" &&
    "action" in input &&
    (input.action === "list_memories" || input.action === "get_memory")
  ) {
    const listing = input.action === "list_memories";
    const projectId = "projectId" in input ? input.projectId : undefined;
    const cursor = "cursor" in input ? input.cursor : undefined;
    const memoryId = "memoryId" in input ? input.memoryId : undefined;
    if (
      !isId(projectId) ||
      Object.keys(input).some(
        (key) =>
          key !== "action" &&
          key !== "projectId" &&
          key !== (listing ? "cursor" : "memoryId"),
      ) ||
      (listing ? cursor !== undefined && !isId(cursor) : !isId(memoryId))
    )
      return reply(400, { error: "invalid_input" });
    if (!current()) return reply(401, { error: "unauthorized" });
    if (!memories) return reply(404, { error: "not_found" });
    try {
      // The paired device sets the owner for both reads; the body never supplies it.
      if (listing) {
        const page = await memories.list(
          device.account,
          projectId,
          typeof cursor === "string" ? cursor : undefined,
        );
        if (!current()) return reply(401, { error: "unauthorized" });
        if (page.kind !== "ok") return reply(404, { error: "not_found" });
        return reply(200, {
          memories: page.memories,
          nextCursor: page.nextCursor,
        });
      }
      if (!isId(memoryId)) return reply(400, { error: "invalid_input" });
      const memory = await memories.get(device.account, projectId, memoryId);
      if (!current()) return reply(401, { error: "unauthorized" });
      return memory
        ? reply(200, { memory })
        : reply(404, { error: "not_found" });
    } catch {
      return reply(503, { error: "project_storage_unavailable" });
    }
  }
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).some(
      (key) =>
        key !== "projectId" &&
        key !== "folderGrantId" &&
        key !== "mode" &&
        key !== "action",
    ) ||
    !("projectId" in input) ||
    !("folderGrantId" in input) ||
    typeof input.projectId !== "string" ||
    !id.test(input.projectId) ||
    typeof input.folderGrantId !== "string" ||
    !id.test(input.folderGrantId)
  )
    return reply(400, { error: "invalid_input" });
  const mode = "mode" in input ? input.mode : "plan";
  if (mode !== "plan" && mode !== "design" && mode !== "execute")
    return reply(400, { error: "invalid_input" });
  const action = "action" in input ? input.action : "bind";
  if (action !== "bind" && action !== "verify")
    return reply(400, { error: "invalid_input" });
  if (!current()) return reply(401, { error: "unauthorized" });
  // Confirm the exact saved grant without recreating or changing it.
  const operation = action === "verify" ? confirm : bind;
  if (!operation) return reply(404, { error: "not_found" });
  try {
    const saved = await operation(
      device.account,
      {
        projectId: input.projectId,
        folderGrantId: input.folderGrantId,
        deviceBindingId: projectDeviceId(device.keyHash),
      },
      mode,
    );
    return saved
      ? reply(200, { ok: true })
      : reply(404, { error: "not_found" });
  } catch {
    return reply(503, { error: "project_storage_unavailable" });
  }
}
