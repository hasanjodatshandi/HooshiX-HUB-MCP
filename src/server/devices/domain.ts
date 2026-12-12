import { createHash } from "node:crypto";

export type DeviceState = "offline" | "ready" | "unreachable";
export type Device = {
  account: string;
  keyHash: string;
  lastSeen: number | undefined;
};
export type DeviceStore = {
  entries(): [string, string][];
  set(account: string, keyHash: string | null): void;
  claim(jti: string, expires: number, now: number): boolean;
};

export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

export { projectDeviceId } from "../../shared/device-binding-id.cjs";
