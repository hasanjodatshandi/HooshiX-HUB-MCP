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

// Derive a noncredential identifier from the authenticated registration on the hub.
export function projectDeviceId(keyHash: string): string {
  const value = createHash("sha256")
    .update("hooshix-project-device-v1\0")
    .update(keyHash)
    .digest("hex")
    .slice(0, 32);
  return value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
