import express from "express";
import type { ProjectWorkflowMode } from "./server/tool-policy.js";
import { PROJECTS_READ_SCOPE } from "./server/tools/projects/project-context.js";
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
    projectWorkflowMode?: ProjectWorkflowMode;
    uploadDownloadHosts?: readonly string[];
  },
) {
  // Mode is supplied by the server composition, not by MCP arguments or HTTP headers.
  const planning = options.projectWorkflowMode !== undefined;
  const capabilities = planning
    ? {
        ...options,
        enableFileWrites: false,
        enableFileEdits: false,
        enableFileDeletes: false,
        enableTerminal: false,
      }
    : options;
  const access = createMcpAccess({
    ...capabilities,
    enableProjects: !!options.services?.projects,
    enableBackgroundRunner: !!options.services?.hub?.runnerJobs,
  });
  // Share one transfer manager across requests so chunks can belong to the same transfer.
  const writeTransferredFile =
    options.services?.hub?.writeTransferredDeviceFile;
  const fileTransfers =
    capabilities.enableFileWrites && writeTransferredFile
      ? createFileTransfers(
          writeTransferredFile,
          undefined,
          undefined,
          options.uploadDownloadHosts,
        )
      : undefined;
  const services = fileTransfers
    ? { ...options.services, fileTransfers }
    : (options.services ?? {});
  const allRequests = createRateLimiter(3000, 60_000, 1);
  const perClient = createRateLimiter(240);
  const perAccount = createRateLimiter(180);
  const app = express();
  const activeRequests = new Map<string, Set<Promise<unknown>>>();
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
      if (options.isAccountActive && !options.isAccountActive(subject)) {
        res.sendStatus(403);
        return;
      }
      // Apply the server read and write switches independently of the token grants.
      const scopes = (res.locals.scopes as string[]).filter(
        (scope) =>
          (scope !== MCP_FILES_READ_SCOPE || capabilities.enableFileReads) &&
          (scope !== MCP_FILES_WRITE_SCOPE || capabilities.enableFileWrites) &&
          (scope !== MCP_FILES_EDIT_SCOPE || capabilities.enableFileEdits) &&
          (scope !== MCP_FILES_DELETE_SCOPE ||
            capabilities.enableFileDeletes) &&
          (scope !== MCP_FILES_LIST_SCOPE || capabilities.enableFileListings) &&
          (scope !== MCP_TERMINAL_SCOPE || capabilities.enableTerminal),
      );
      const projectInstructions =
        services.projects && scopes.includes(PROJECTS_READ_SCOPE)
          ? "HooshiX project memory lives on the hub and does not require the device, file tools, or help. Use only the tools needed for the user’s goal. For extra guidance, help accepts a tool name or a goal: create, resume, plan, memory, or files. Help is optional; never search for it on the web. For a project name supplied by the user, use project_context with projectName as entered; do not substitute a remembered or guessed ID. When creating a project for a named device, resolve its device_id from device_status and pass it to project_create. If more than one device has that name, ask which one. If the user identifies a device when looking up a project, pass its device_id to project_context or project_list. If either tool still reports ambiguity, ask the user to select a project from the returned choices and stop until they answer. If no project is found, report that; do not search the web, scan the work folder, or create a project as a fallback. Only change a project when the user requests it."
          : undefined;
      const server = new McpServer(
        { name: "hooshix-hub-mcp", version: "0.0.1" },
        projectInstructions ? { instructions: projectInstructions } : undefined,
      );
      registerMcpTools(
        server,
        {
          subject,
          scopes,
          ...(options.projectWorkflowMode === undefined
            ? {}
            : { projectWorkflowMode: options.projectWorkflowMode }),
          services,
        },
        async (action) => {
          if (options.isAccountActive && !options.isAccountActive(subject))
            return {
              isError: true,
              content: [{ type: "text", text: "Account access has ended." }],
            };
          const active =
            activeRequests.get(subject) ?? new Set<Promise<unknown>>();
          const running = Promise.resolve().then(action);
          active.add(running);
          activeRequests.set(subject, active);
          try {
            return await running;
          } finally {
            active.delete(running);
            if (active.size === 0) activeRequests.delete(subject);
          }
        },
      );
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
  return Object.assign(app, {
    async drainAccount(account: string) {
      await Promise.allSettled(activeRequests.get(account) ?? []);
      fileTransfers?.purgeAccount(account);
    },
  });
}
