import { z } from "zod";
import uploadConfig from "./attachment-download-config.json" with { type: "json" };

const port = z.number().int().min(1024).max(65535);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{3,100}$/);
// Exact hostnames are the default; the OpenAI root explicitly enables its whole namespace.
export const attachmentDownloadRoot = "oaiusercontent.com";
const uploadDownloadHost = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*oaiusercontent\.com$/)
  .refine((host) => host.trim() === host);
// Validate shipped defaults with the same rules as operator overrides.
const uploadDownloadHostList = z
  .array(uploadDownloadHost)
  .max(32)
  .refine((hosts) => new Set(hosts).size === hosts.length);
export const defaultUploadDownloadHosts = Object.freeze(
  uploadDownloadHostList.parse(uploadConfig.uploadDownloadHosts),
);
const shape = z
  .object({
    origin: z.string().url(),
    realm: identifier.optional(),
    identityProvider: z.enum(["keycloak", "native"]).default("keycloak"),
    deviceClientId: identifier,
    browserApprovalClientId: identifier,
    devicePort: port,
    mcpPort: port,
    relayPort: port,
    uploadDownloadHosts: uploadDownloadHostList.default(() => [
      ...defaultUploadDownloadHosts,
    ]),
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
  const native = config.identityProvider === "native";
  if (native === (config.realm !== undefined))
    throw new Error("Specify a realm only for Keycloak.");
  const realmPath = native ? "/oauth" : "/realms/" + config.realm;
  const jwksPath =
    realmPath + (native ? "/jwks" : "/protocol/openid-connect/certs");
  return {
    ...config,
    realmPath,
    jwksPath,
    issuer: config.origin + realmPath,
    resource: config.origin + "/mcp",
  };
}
