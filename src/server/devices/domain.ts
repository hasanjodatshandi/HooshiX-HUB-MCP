import { createHash } from "node:crypto";

export type DeviceState = "offline" | "ready" | "unreachable";
export type DeviceRegistration = {
  generation: number;
  installationId?: string;
};
export type Device = {
  account: string;
  keyHash: string;
  name?: string | undefined;
  registration?: DeviceRegistration | undefined;
  lastSeen: number | undefined;
};
export type DeviceRecord = [
  account: string,
  keyHash: string,
  name?: string | null,
  registration?: DeviceRegistration,
];
export type DeviceStore = {
  entries(): DeviceRecord[];
  set(
    account: string,
    keyHash: string | null,
    name?: string,
    removeHashes?: readonly string[],
    registration?: DeviceRegistration,
  ): void;
  claim(jti: string, expires: number, now: number): boolean;
  purgeAccount(account: string): void;
};

export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

export { projectDeviceId } from "../../shared/device-binding-id.cjs";

// Public MCP selectors follow the RFC UUID layout required by older connector schemas.
export function publicDeviceId(bindingId: string): string {
  const value = digest("hooshix-mcp-device-v1\0" + bindingId);
  const variant = ((parseInt(value[16]!, 16) & 3) | 8).toString(16);
  return [
    value.slice(0, 8),
    value.slice(8, 12),
    "8" + value.slice(13, 16),
    variant + value.slice(17, 20),
    value.slice(20, 32),
  ].join("-");
}
