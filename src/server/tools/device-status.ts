import { z } from "zod/v4";
import type { DeviceState } from "../hub.js";
import type { McpTool, ToolContext } from "./register-tools.js";

// Use the hub's internal address, never an address supplied by the chat.
async function readDeviceStatus({
  subject,
  services,
}: ToolContext): Promise<DeviceState> {
  const hub = services.hub;
  const localOrigin = hub?.localOrigin();
  if (!hub || !localOrigin) return "unreachable";
  const credential = hub.statusCredential(subject);
  if (!credential) return "offline";
  try {
    const response = await fetch(localOrigin + "/status", {
      method: "POST",
      headers: { authorization: "Bearer " + credential },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) return "unreachable";
    const { state } = await response.json();
    return state === "ready" || state === "offline" ? state : "unreachable";
  } catch {
    return "unreachable";
  }
}

export const deviceStatusTool: McpTool = {
  audience: "authenticated",
  register(server, context) {
    server.registerTool(
      "device_status",
      {
        description:
          "List your paired devices, their IDs and online status. Use device_id to target a terminal or background command.",
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true },
      },
      async () => {
        const state = await readDeviceStatus(context);
        const devices =
          context.services.hub?.listDevices?.(context.subject) ?? [];
        return {
          content: [
            { type: "text", text: "Device status: " + state + "." },
            ...devices.map((device) => ({
              type: "text" as const,
              text: JSON.stringify(device),
            })),
          ],
          structuredContent: { state, devices },
        };
      },
    );
  },
};
