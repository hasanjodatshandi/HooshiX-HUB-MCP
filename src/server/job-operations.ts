import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DeviceOperation } from "./device-jobs.js";

type BackgroundOperation = {
  scope: string;
  parse(input: unknown): DeviceOperation | undefined;
  formatResult(result: unknown): CallToolResult;
};

// Only operations explicitly registered here can run in the background.
// No background operations are currently enabled.
export const backgroundOperations: ReadonlyMap<string, BackgroundOperation> =
  new Map();
