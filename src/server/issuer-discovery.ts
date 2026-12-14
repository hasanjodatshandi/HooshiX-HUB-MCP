import { get } from "node:http";
import type { Express } from "express";
import {
  OFFLINE_ACCESS_SCOPE,
  MCP_FILES_READ_SCOPE,
  MCP_FILES_WRITE_SCOPE,
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_DELETE_SCOPE,
  MCP_FILES_LIST_SCOPE,
  MCP_TERMINAL_SCOPE,
  MCP_STATUS_SCOPE,
  MCP_PROJECTS_READ,
  MCP_PROJECTS_WRITE,
  MCP_RUNNER_RUN,
} from "../mcp-access.js";

type IssuerRequest = (path: string) => Promise<Response>;

// Creates a request function that reaches Keycloak through a local relay.
// The hub uses it to fetch sign-in settings and public keys for checking token signatures.
// The connection stays on this machine; the Host header identifies the Keycloak site.
export function createIssuerRelay(
  origin: string,
  port: number,
  nativeTlsOrigin = false,
): IssuerRequest {
  const host = new URL(origin).host;
  return (path) => {
    return new Promise((resolve, reject) => {
      const req = get(
        {
          hostname: "127.0.0.1",
          port,
          path,
          headers: {
            Host: host,
            ...(nativeTlsOrigin ? { "X-Forwarded-Proto": "https" } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 64 * 1024) {
              response.destroy(new Error("Issuer response is too large"));
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", reject);
          response.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: response.statusCode ?? 502,
              }),
            ),
          );
        },
      );
      req.setTimeout(3000, () => req.destroy(new Error("Issuer timeout")));
      req.on("error", reject);
    });
  };
}

// Adds MCP routes that tell ChatGPT where to sign in and where to exchange a code for a token.
// They read Keycloak's sign-in settings and advertise only the options supported by this hub.
// These routes do not sign users in or return credentials or tokens.
export function attachIssuerDiscovery(
  app: Express,
  {
    realm,
    issuer,
    request: issuerRequest,
    enableOfflineAccess = false,
    enableFileReads = false,
    enableFileWrites = false,
    enableFileEdits = false,
    enableFileDeletes = false,
    enableFileListings = false,
    enableTerminal = false,
    enableProjects = false,
    enableBackgroundRunner = false,
  }: {
    realm: string;
    issuer: string;
    request: IssuerRequest;
    enableOfflineAccess?: boolean;
    enableFileReads?: boolean;
    enableFileWrites?: boolean;
    enableFileEdits?: boolean;
    enableFileDeletes?: boolean;
    enableFileListings?: boolean;
    enableTerminal?: boolean;
    enableProjects?: boolean;
    enableBackgroundRunner?: boolean;
  },
) {
  const oidc = realm + "/.well-known/openid-configuration";
  const oauth = "/.well-known/oauth-authorization-server" + realm;
  app.get([oidc, oauth], async (req, res) => {
    try {
      const raw = await issuerRequest(req.path);
      if (!raw.ok) throw new Error("Identity provider unavailable");
      const data = await raw.json();
      if (
        data.issuer !== issuer ||
        !Array.isArray(data.code_challenge_methods_supported) ||
        !data.code_challenge_methods_supported.includes("S256")
      ) {
        throw new Error("Unexpected identity provider metadata");
      }
      if (
        enableOfflineAccess &&
        (!Array.isArray(data.scopes_supported) ||
          !data.scopes_supported.includes(OFFLINE_ACCESS_SCOPE) ||
          !Array.isArray(data.grant_types_supported) ||
          !data.grant_types_supported.includes("refresh_token"))
      ) {
        throw new Error("Issuer does not advertise offline refresh");
      }
      delete data.registration_endpoint;
      delete data.userinfo_endpoint;
      data.token_endpoint_auth_methods_supported = ["none"];
      // Advertise only the scopes supported by this connection.
      data.scopes_supported = [
        "openid",
        ...(enableOfflineAccess ? [OFFLINE_ACCESS_SCOPE] : []),
        MCP_STATUS_SCOPE,
        ...(enableFileReads ? [MCP_FILES_READ_SCOPE] : []),
        ...(enableFileWrites ? [MCP_FILES_WRITE_SCOPE] : []),
        ...(enableFileEdits ? [MCP_FILES_EDIT_SCOPE] : []),
        ...(enableFileDeletes ? [MCP_FILES_DELETE_SCOPE] : []),
        ...(enableFileListings ? [MCP_FILES_LIST_SCOPE] : []),
        ...(enableTerminal ? [MCP_TERMINAL_SCOPE] : []),
        ...(enableBackgroundRunner ? [MCP_RUNNER_RUN] : []),
        ...(enableProjects ? [MCP_PROJECTS_READ, MCP_PROJECTS_WRITE] : []),
      ];
      data.code_challenge_methods_supported = ["S256"];
      res.set("Cache-Control", "no-store").json(data);
    } catch {
      res.status(503).json({ error: "pilot_issuer_unavailable" });
    }
  });
}
