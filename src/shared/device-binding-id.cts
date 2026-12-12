import { createHash } from "node:crypto";

// This identifier binds a folder grant to the paired device without exposing its key.
export function projectDeviceId(keyHash: string): string {
  const value = createHash("sha256")
    .update("hooshix-project-device-v1\0")
    .update(keyHash)
    .digest("hex")
    .slice(0, 32);
  return value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
