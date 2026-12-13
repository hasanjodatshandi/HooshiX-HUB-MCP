import { defineEntity, p } from "@mikro-orm/core";

const jobSchema = defineEntity({
  name: "DeviceJobEntity",
  tableName: "device_jobs",
  properties: {
    id: p.text().primary(),
    account: p.text(),
    device: p.text().nullable(),
    operation: p.text(),
    input: p.text(),
    background: p.integer(),
    status: p.enum(["queued", "running", "complete", "failed", "interrupted"]),
    result: p.text().nullable(),
    expiresAt: p.bigint("number").fieldName("expires_at"),
  },
  indexes: [
    { name: "device_jobs_expiry", properties: ["expiresAt"] },
    { name: "device_jobs_account", properties: ["account", "background"] },
  ],
});

export class DeviceJobEntity extends jobSchema.class {}
jobSchema.setClass(DeviceJobEntity);
