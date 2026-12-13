import { defineEntity, p } from "@mikro-orm/core";

const projectSchema = defineEntity({
  name: "ProjectEntity",
  tableName: "projects",
  properties: {
    owner: p.text().primary(),
    id: p.text().primary(),
    requestId: p.text().fieldName("request_id"),
    name: p.text(),
    goal: p.text(),
    createdOnDevice: p.text().fieldName("created_on_device").nullable(),
    revision: p.bigint("number"),
    createdAt: p.bigint("number").fieldName("created_at"),
    updatedAt: p.bigint("number").fieldName("updated_at").default(0),
  },
  uniques: [{ properties: ["owner", "requestId"] }],
});
export class ProjectEntity extends projectSchema.class {}
projectSchema.setClass(ProjectEntity);

const archiveSchema = defineEntity({
  name: "ProjectArchiveEntity",
  tableName: "project_archive",
  properties: {
    project: p
      .manyToOne(ProjectEntity)
      .joinColumns("owner", "project_id")
      .primary()
      .deleteRule("cascade"),
    archivedAt: p.bigint("number").fieldName("archived_at"),
  },
});
export class ProjectArchiveEntity extends archiveSchema.class {}
archiveSchema.setClass(ProjectArchiveEntity);

const mutationSchema = defineEntity({
  name: "ProjectMutationEntity",
  tableName: "project_mutations",
  properties: {
    owner: p.text().primary(),
    operation: p.text().primary(),
    requestId: p.text().fieldName("request_id").primary(),
    payload: p.text(),
    receipt: p.text(),
  },
});
export class ProjectMutationEntity extends mutationSchema.class {}
mutationSchema.setClass(ProjectMutationEntity);

const memorySchema = defineEntity({
  name: "ProjectMemoryEntity",
  tableName: "project_memories",
  properties: {
    project: p
      .manyToOne(ProjectEntity)
      .joinColumns("owner", "project_id")
      .primary()
      .deleteRule("cascade"),
    id: p.text().primary(),
    title: p.text(),
    content: p.text(),
    createdAt: p.bigint("number").fieldName("created_at"),
    updatedAt: p.bigint("number").fieldName("updated_at"),
  },
});
export class ProjectMemoryEntity extends memorySchema.class {}
memorySchema.setClass(ProjectMemoryEntity);

const taskSchema = defineEntity({
  name: "ProjectTaskEntity",
  tableName: "project_tasks",
  properties: {
    project: p
      .manyToOne(ProjectEntity)
      .joinColumns("owner", "project_id")
      .primary(),
    id: p.text().primary(),
    title: p.text(),
    status: p.enum(["todo", "doing", "blocked", "done"]),
    dependencyId: p.text().fieldName("dependency_id").nullable(),
    updatedAt: p.bigint("number").fieldName("updated_at"),
  },
  indexes: [
    {
      name: "project_tasks_updated",
      properties: ["project", "updatedAt", "id"],
    },
  ],
});
export class ProjectTaskEntity extends taskSchema.class {}
taskSchema.setClass(ProjectTaskEntity);

const checkpointSchema = defineEntity({
  name: "ProjectCheckpointEntity",
  tableName: "project_checkpoints",
  properties: {
    project: p
      .manyToOne(ProjectEntity)
      .joinColumns("owner", "project_id")
      .primary(),
    id: p.text().primary(),
    revision: p.bigint("number"),
    summary: p.text(),
    nextStep: p.text().fieldName("next_step"),
    decisions: p.text(),
    blockers: p.text(),
    savedAt: p.bigint("number").fieldName("saved_at"),
  },
  uniques: [{ properties: ["project", "revision"] }],
});
export class ProjectCheckpointEntity extends checkpointSchema.class {}
checkpointSchema.setClass(ProjectCheckpointEntity);

const taskArchiveSchema = defineEntity({
  name: "ProjectTaskArchiveEntity",
  tableName: "project_task_archive",
  properties: {
    task: p
      .manyToOne(ProjectTaskEntity)
      .joinColumns("owner", "project_id", "task_id")
      .primary()
      .deleteRule("cascade"),
    archivedAt: p.bigint("number").fieldName("archived_at"),
  },
});
export class ProjectTaskArchiveEntity extends taskArchiveSchema.class {}
taskArchiveSchema.setClass(ProjectTaskArchiveEntity);

const workspaceSchema = defineEntity({
  name: "ProjectWorkspaceEntity",
  tableName: "project_workspaces",
  properties: {
    project: p
      .manyToOne(ProjectEntity)
      .joinColumns("owner", "project_id")
      .primary()
      .deleteRule("cascade"),
    deviceBindingId: p.text().fieldName("device_binding_id").primary(),
    folderGrantId: p.text().fieldName("folder_grant_id"),
    mode: p.enum(["plan", "design", "execute"]).default("plan"),
  },
});
export class ProjectWorkspaceEntity extends workspaceSchema.class {}
workspaceSchema.setClass(ProjectWorkspaceEntity);

const deleteReceiptSchema = defineEntity({
  name: "ProjectDeleteReceiptEntity",
  tableName: "project_delete_receipts",
  properties: {
    owner: p.text().primary(),
    requestHash: p.text().fieldName("request_hash").primary(),
    fingerprint: p.text(),
    projectId: p.text().fieldName("project_id"),
    revision: p.bigint("number"),
    deletedAt: p.bigint("number").fieldName("deleted_at"),
  },
});
export class ProjectDeleteReceiptEntity extends deleteReceiptSchema.class {}
deleteReceiptSchema.setClass(ProjectDeleteReceiptEntity);

const retiredRequestSchema = defineEntity({
  name: "ProjectRetiredRequestEntity",
  tableName: "project_retired_create_requests",
  properties: {
    owner: p.text().primary(),
    requestHash: p.text().fieldName("request_hash").primary(),
  },
});
export class ProjectRetiredRequestEntity extends retiredRequestSchema.class {}
retiredRequestSchema.setClass(ProjectRetiredRequestEntity);

export const projectEntities = [
  ProjectEntity,
  ProjectArchiveEntity,
  ProjectMutationEntity,
  ProjectMemoryEntity,
  ProjectTaskEntity,
  ProjectCheckpointEntity,
  ProjectTaskArchiveEntity,
  ProjectWorkspaceEntity,
  ProjectDeleteReceiptEntity,
  ProjectRetiredRequestEntity,
] as const;
