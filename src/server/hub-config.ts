import { z } from "zod";

const port = z.number().int().min(1024).max(65535);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{3,100}$/);
const shape = z
  .object({
    origin: z.string().url(),
    realm: identifier,
    deviceClientId: identifier,
    browserApprovalClientId: identifier,
    devicePort: port,
    mcpPort: port,
    relayPort: port,
  })
  .strict();

// Default hub settings; a separate instance can supply its own config file.
export const defaultHubConfig = {
  origin: "https://hub.hooshix-agent.ir",
  realm: "hooshix-hub",
  deviceClientId: "hooshix-device",
  browserApprovalClientId: "hooshix-browser-approval",
  devicePort: 45894,
  mcpPort: 45895,
  relayPort: 45897,
} as const;

export function parseHubConfig(input: unknown) {
  const config = shape.parse(input);
  const url = new URL(config.origin);
  if (
    url.protocol !== "https:" ||
    url.origin !== config.origin ||
    new Set([config.devicePort, config.mcpPort, config.relayPort]).size !== 3
  )
    throw new Error(
      "Hub origin must be canonical HTTPS and loopback ports must be distinct.",
    );
  const realmPath = "/realms/" + config.realm;
  return {
    ...config,
    realmPath,
    issuer: config.origin + realmPath,
    resource: config.origin + "/mcp",
  };
}
