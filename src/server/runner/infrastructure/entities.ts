import { defineEntity, p } from "@mikro-orm/core";

const credentialSchema = defineEntity({
  name: "RunnerCredentialEntity",
  tableName: "runner_credentials",
  properties: {
    device: p.text().primary(),
    account: p.text(),
    hash: p.text().unique(),
  },
});
export class RunnerCredentialEntity extends credentialSchema.class {}
credentialSchema.setClass(RunnerCredentialEntity);

const cancellationSchema = defineEntity({
  name: "RunnerCancellationEntity",
  tableName: "runner_cancellations",
  properties: { id: p.text().primary() },
});
export class RunnerCancellationEntity extends cancellationSchema.class {}
cancellationSchema.setClass(RunnerCancellationEntity);

const progress = {
  status: () =>
    p.enum([
      "queued",
      "running",
      "complete",
      "failed",
      "cancelled",
      "interrupted",
    ]),
  seq: () => p.bigint("number"),
  percent: () => p.integer().nullable(),
  output: () => p.text().nullable(),
};
const jobSchema = defineEntity({
  name: "RunnerJobEntity",
  tableName: "runner_jobs",
  properties: {
    id: p.text().primary(),
    device: p.text(),
    account: p.text(),
    request: p.text(),
    ...progress,
  },
  uniques: [{ properties: ["account", "request"] }],
});
export class RunnerJobEntity extends jobSchema.class {}
jobSchema.setClass(RunnerJobEntity);

const reportSchema = defineEntity({
  name: "RunnerReportEntity",
  tableName: "runner_job_reports",
  properties: {
    id: p.text().primary(),
    ...progress,
    seq: p.bigint("number").primary(),
  },
});
export class RunnerReportEntity extends reportSchema.class {}
reportSchema.setClass(RunnerReportEntity);

const projectSchema = defineEntity({
  name: "RunnerProjectEntity",
  tableName: "runner_project_jobs",
  properties: {
    id: p.text().primary(),
    projectId: p.text().fieldName("project"),
    folderGrantId: p.text().fieldName("grant_id"),
  },
});
export class RunnerProjectEntity extends projectSchema.class {}
projectSchema.setClass(RunnerProjectEntity);

export const runnerEntities = [
  RunnerCredentialEntity,
  RunnerCancellationEntity,
  RunnerJobEntity,
  RunnerReportEntity,
  RunnerProjectEntity,
];
