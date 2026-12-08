import express from "express";
import { createFileTransfers } from "./server/tools/files/file-transfers.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  registerMcpTools,
  type ToolServices,
} from "./server/tools/register-tools.js";
import {
  clientRateKey,
  createRateLimiter,
  replyRateLimited,
} from "./server/rate-limit.js";
import {
  createMcpAccess,
  MCP_FILES_READ_SCOPE,
  MCP_FILES_WRITE_SCOPE,
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_DELETE_SCOPE,
  MCP_FILES_LIST_SCOPE,
  MCP_TERMINAL_SCOPE,
  type McpAccessOptions,
} from "./mcp-access.js";

/**
 * Builds the Express app for MCP without opening a listening port.
 * Publishes OAuth resource metadata, then rate-limits and authenticates MCP requests.
 * Registers tools allowed for the authenticated account and passes the request to MCP.
 */
export function createMcpServer(
  options: McpAccessOptions & {
    services?: ToolServices;
    uploadDownloadHosts?: readonly string[];
  },
) {
  const access = createMcpAccess({ ...options, enableProjects: !!options.services?.projects });
  // Share one transfer manager across requests so chunks can belong to the same transfer.
  const writeTransferredFile =
    options.services?.hub?.writeTransferredDeviceFile;
  const services =
    options.enableFileWrites && writeTransferredFile
      ? {
          ...options.services,
          fileTransfers: createFileTransfers(
            writeTransferredFile, undefined, undefined, options.uploadDownloadHosts,
          ),
        }
      : (options.services ?? {});
  const allRequests = createRateLimiter(3000, 60_000, 1);
  const perClient = createRateLimiter(240);
  const perAccount = createRateLimiter(180);
  const app = express();
  const resourcePath = new URL(options.resource).pathname;
  app.disable("x-powered-by");
  app.get(
    "/.well-known/oauth-protected-resource" + resourcePath,
    (_req, res) => {
      res.json(access.metadata);
    },
  );
  app.post(
    resourcePath,
    async (req, res, next) => {
      const retry = perClient(clientRateKey(req)) || allRequests("all");
      if (retry) return replyRateLimited(res, retry);
      // Authenticate every request, including tool discovery.
      const result = await access.check(req.get("authorization"));
      if (result.status === 200) {
        const accountRetry = perAccount(result.subject);
        if (accountRetry) return replyRateLimited(res, accountRetry);
        res.locals.subject = result.subject;
        res.locals.scopes = result.scopes;
        next();
        return;
      }
      res.set("WWW-Authenticate", result.challenge).status(result.status).end();
    },
    express.json({ limit: "32kb" }),
    async (req, res) => {
      const subject =
        typeof res.locals.subject === "string" ? res.locals.subject : "";
      const server = new McpServer({
        name: "hooshix-hub-mcp",
        version: "0.0.1",
      });
      // Apply the server read and write switches independently of the token grants.
      const scopes = (res.locals.scopes as string[]).filter(
        (scope) =>
          (scope !== MCP_FILES_READ_SCOPE || options.enableFileReads) &&
          (scope !== MCP_FILES_WRITE_SCOPE || options.enableFileWrites) &&
          (scope !== MCP_FILES_EDIT_SCOPE || options.enableFileEdits) &&
          (scope !== MCP_FILES_DELETE_SCOPE || options.enableFileDeletes) &&
          (scope !== MCP_FILES_LIST_SCOPE || options.enableFileListings) &&
          (scope !== MCP_TERMINAL_SCOPE || options.enableTerminal),
      );
      registerMcpTools(server, {
        subject,
        scopes,
        services,
      });
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void server.close().catch(() => undefined);
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    },
  );
  return app;
}
