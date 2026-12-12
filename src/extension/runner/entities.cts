import { defineEntity, p } from "@mikro-orm/core";

const controlSchema = defineEntity({
  name: "PreviewControlEntity",
  tableName: "preview_control",
  properties: {
    id: p.integer().primary().autoincrement(false),
    enabled: p.integer(),
  },
});
export class PreviewControlEntity extends controlSchema.class {}
controlSchema.setClass(PreviewControlEntity);

const previewJobSchema = defineEntity({
  name: "PreviewJobEntity",
  tableName: "preview_jobs",
  properties: {
    id: p
      .text()
      .primary()
      .$type<`${string}-${string}-${string}-${string}-${string}`>(),
    owner: p.text(),
    requestId: p.text().fieldName("request_id"),
    status: p.enum(["queued", "running", "complete", "interrupted"]),
    progress: p.integer(),
    starts: p.integer(),
    output: p.text().nullable(),
  },
  uniques: [{ properties: ["owner", "requestId"] }],
});
export class PreviewJobEntity extends previewJobSchema.class {}
previewJobSchema.setClass(PreviewJobEntity);

const progress = {
  status: () =>
    p.enum(["running", "complete", "failed", "interrupted", "cancelled"]),
  seq: () => p.bigint("number"),
  percent: () => p.integer(),
  output: () => p.text(),
};
const localSchema = defineEntity({
  name: "RunnerLocalEntity",
  tableName: "runner_local",
  properties: { id: p.text().primary(), ...progress, ack: p.bigint("number") },
});
export class RunnerLocalEntity extends localSchema.class {}
localSchema.setClass(RunnerLocalEntity);

const outboxSchema = defineEntity({
  name: "RunnerOutboxEntity",
  tableName: "runner_outbox",
  properties: {
    id: p.text().primary(),
    ...progress,
    seq: p.bigint("number").primary(),
  },
});
export class RunnerOutboxEntity extends outboxSchema.class {}
outboxSchema.setClass(RunnerOutboxEntity);

const profileSchema = defineEntity({
  name: "RunnerProfileEntity",
  tableName: "runner_local_profiles",
  properties: {
    id: p.text().primary(),
    projectId: p.text().fieldName("project"),
    folderGrantId: p.text().fieldName("grant_id"),
    started: p.integer().default(0),
  },
});
export class RunnerProfileEntity extends profileSchema.class {}
profileSchema.setClass(RunnerProfileEntity);
