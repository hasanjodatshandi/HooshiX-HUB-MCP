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

// The live ChatGPT connection may still call the previous tool name; the launcher
// sets this flag so an update does not break an already-installed connector.
const statusToolName = () =>
  process.env.HOOSHIX_LEGACY_STATUS_NAME === "1"
    ? "preview_status"
    : "device_status";

export const deviceStatusTool: McpTool = {
  audience: "authenticated",
  register(server, context) {
    server.registerTool(
      statusToolName(),
      {
        description:
          "Report whether the device associated with the signed-in account is online.",
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true },
      },
      async () => {
        const state = await readDeviceStatus(context);
        return {
          content: [{ type: "text", text: "Device status: " + state + "." }],
        };
      },
    );
  },
};
