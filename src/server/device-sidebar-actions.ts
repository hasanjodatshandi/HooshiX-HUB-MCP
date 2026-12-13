import { projectDeviceId } from "./devices/domain.js";
import { z } from "zod/v4";
import type { ProjectServices } from "./projects/application/services.js";

const write = { requestId: z.uuid() };
const project = { projectId: z.uuid() };
const job = { jobId: z.uuid() };
const input = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create_project"),
    ...write,
    name: z.string().min(1).max(240),
    goal: z.string().min(1).max(4000),
  }),
  z.strictObject({
    action: z.literal("rename_project"),
    ...project,
    ...write,
    name: z.string().min(1).max(240),
  }),
  z.strictObject({
    action: z.literal("delete_project"),
    ...project,
    ...write,
    archiveRequestId: z.uuid(),
    name: z.string().min(1).max(240),
  }),
  z.strictObject({
    action: z.literal("create_memory"),
    ...project,
    ...write,
    title: z.string().min(1).max(240),
    content: z.string().min(1).max(16_384),
  }),
  z.strictObject({
    action: z.literal("delete_memory"),
    ...project,
    ...write,
    memoryId: z.uuid(),
  }),
  z.strictObject({
    action: z.literal("list_jobs"),
    source: z.enum(["runner", "device"]),
    beforeJobId: z.uuid().optional(),
  }),
  z.strictObject({
    action: z.literal("delete_job"),
    ...job,
    source: z.enum(["runner", "device"]),
  }),
]);

export type DeviceSidebarActions = ReturnType<
  typeof createDeviceSidebarActions
>;

export function createDeviceSidebarActions(
  projects: ProjectServices,
  jobs: {
    list(
      owner: string,
      device: string,
      source: "runner" | "device",
      cursor?: string,
    ): Promise<object | undefined>;
    delete(
      owner: string,
      device: string,
      source: "runner" | "device",
      id: string,
    ): Promise<boolean>;
  },
) {
  return async (
    owner: string,
    device: string,
    raw: unknown,
    current: () => boolean,
  ) => {
    const checked = input.safeParse(raw);
    if (!checked.success) return { error: "invalid_input" };
    const action = checked.data;
    if (!current()) return { error: "unauthorized" };
    if (action.action === "list_jobs")
      return (
        (await jobs.list(owner, device, action.source, action.beforeJobId)) ?? {
          error: "not_found",
        }
      );
    if (action.action === "delete_job")
      return (await jobs.delete(owner, device, action.source, action.jobId))
        ? { ok: true }
        : { error: "job_not_finished_or_not_found" };
    if (action.action === "create_project") {
      const created = await projects.create(
        owner,
        action,
        projectDeviceId(device),
      );
      return created.kind === "ok"
        ? { project: created.project }
        : { error: created.kind };
    }
    const saved = await projects.get(owner, action.projectId);
    if (!current()) return { error: "unauthorized" };
    if (!saved) return { error: "not_found" };
    let change = {
      projectId: saved.id,
      expectedRevision: saved.revision,
      requestId: action.requestId,
    };
    if (action.action === "delete_project") {
      if (saved.name !== action.name) return { error: "name_mismatch" };
      if (saved.archivedAt === undefined) {
        const archive = await projects.archiveProject(owner, {
          ...change,
          archived: true,
          requestId: action.archiveRequestId,
        });
        if (archive.kind !== "ok") return { error: archive.kind };
        change = { ...change, expectedRevision: archive.value.revision };
      }
      if (!current()) return { error: "unauthorized" };
      const result = await projects.deleteProject(owner, {
        ...change,
        confirmName: action.name,
      });
      return result.kind === "ok" ? { ok: true } : { error: result.kind };
    }
    const result =
      action.action === "rename_project"
        ? await projects.rename(owner, { ...change, name: action.name })
        : action.action === "create_memory"
          ? await projects.memories.create(owner, {
              ...change,
              title: action.title,
              content: action.content,
            })
          : await projects.memories.delete(owner, {
              ...change,
              memoryId: action.memoryId,
            });
    return result.kind === "ok" ? { ok: true } : { error: result.kind };
  };
}
