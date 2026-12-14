import { jwtVerify, type JWTVerifyGetKey } from "jose";

export interface McpAccessOptions {
  issuer: string; // Expected URL of the token issuer.
  resource: string; // MCP service URL expected in the token's audience.
  isAccountActive?: (id: string) => boolean; // Checks whether the account can access MCP.
  isTokenCurrent?: (id: string, generation: unknown) => boolean;
  filterAccountScopes?: (
    id: string,
    scopes: readonly string[],
  ) => readonly string[];
  allowedSubject?: string; // Single allowed account ID if no callback or list is set.
  allowedSubjects?: readonly string[]; // Allowed account IDs if no callback is set.
  resolveKey: JWTVerifyGetKey;
  enableOfflineAccess?: boolean;
  enableFileReads?: boolean;
  enableFileWrites?: boolean;
  enableFileEdits?: boolean;
  enableFileDeletes?: boolean;
  enableFileListings?: boolean;
  enableTerminal?: boolean;
  enableProjects?: boolean;
  enableBackgroundRunner?: boolean;
}
export const OFFLINE_ACCESS_SCOPE = "offline_access";
export const MCP_STATUS_SCOPE = "mcp:status:read";
export const MCP_FILES_READ_SCOPE = "mcp:files:read";
export const MCP_FILES_WRITE_SCOPE = "mcp:files:write";
export const MCP_TERMINAL_SCOPE = "mcp:terminal:shell";
export const MCP_FILES_LIST_SCOPE = "mcp:files:list";
export const MCP_FILES_DELETE_SCOPE = "mcp:files:delete";
export const MCP_FILES_EDIT_SCOPE = "mcp:files:edit";
export const MCP_PROJECTS_READ = "mcp:projects:read";
export const MCP_PROJECTS_WRITE = "mcp:projects:write";
export const MCP_RUNNER_RUN = "mcp:runner:run";
/**
 * Requires a valid HTTPS URL with no username, password, query, or fragment.
 * Returns the original string unchanged and does not send a request.
 */
function httpsUrl(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Configured issuer and resource must be canonical HTTPS URLs.",
    );
  }
  return value;
}
/**
 * Sets up access checks for requests to the hub's MCP endpoint.
 * The metadata tells clients which authorization server and scope to use.
 * The check function verifies each request's token, account access, and required scope.
 */
export function createMcpAccess(options: McpAccessOptions) {
  const issuer = httpsUrl(options.issuer);
  const resource = httpsUrl(options.resource);
  const { resolveKey } = options;
  const subjects = new Set(
    options.allowedSubjects ?? [options.allowedSubject ?? ""],
  );
  if (
    !options.isAccountActive &&
    (!subjects.size || [...subjects].some((value) => !value.trim()))
  )
    throw new Error("Configured user is required.");
  const metadataUrl = new URL(
    "/.well-known/oauth-protected-resource" + new URL(resource).pathname,
    resource,
  ).href;
  // Advertise read and write as separate scopes only when their features are enabled.
  // Listing a scope here does not grant it; each tool still requires it in the verified token.
  const metadata = Object.freeze({
    resource,
    authorization_servers: Object.freeze([issuer]),
    scopes_supported: Object.freeze([
      // Clients use this list when the initial challenge omits a scope.
      ...(options.enableOfflineAccess ? [OFFLINE_ACCESS_SCOPE] : []),
      MCP_STATUS_SCOPE,
      ...(options.enableBackgroundRunner ? [MCP_RUNNER_RUN] : []),
      ...(options.enableFileReads ? [MCP_FILES_READ_SCOPE] : []),
      ...(options.enableFileWrites ? [MCP_FILES_WRITE_SCOPE] : []),
      ...(options.enableFileEdits ? [MCP_FILES_EDIT_SCOPE] : []),
      ...(options.enableFileDeletes ? [MCP_FILES_DELETE_SCOPE] : []),
      ...(options.enableFileListings ? [MCP_FILES_LIST_SCOPE] : []),
      ...(options.enableTerminal ? [MCP_TERMINAL_SCOPE] : []),
      ...(options.enableProjects
        ? [MCP_PROJECTS_READ, MCP_PROJECTS_WRITE]
        : []),
    ]),
  });
  const challenge = (
    error: "invalid_token" | "insufficient_scope" | undefined,
  ) =>
    'Bearer resource_metadata="' +
    metadataUrl +
    '"' +
    (error ? ', error="' + error + '"' : "") +
    (error === "insufficient_scope"
      ? ', scope="' + MCP_STATUS_SCOPE + '"'
      : "");
  async function check(authorization: string | undefined) {
    const m =
      typeof authorization === "string" && authorization.length < 8192
        ? /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(authorization)
        : null;
    if (!m?.[1])
      return { status: 401 as const, challenge: challenge(undefined) };
    try {
      const { payload } = await jwtVerify(m[1], resolveKey, {
        issuer,
        audience: resource,
        typ: "at+jwt",
        algorithms: ["ES256"],
        requiredClaims: ["iss", "aud", "sub", "iat", "exp"],
        maxTokenAge: "5m",
        clockTolerance: 5,
      });
      if (
        options.isTokenCurrent &&
        (typeof payload.sub !== "string" ||
          !options.isTokenCurrent(payload.sub, payload.session_generation))
      )
        return { status: 401 as const, challenge: challenge("invalid_token") };
      if (
        typeof payload.sub !== "string" ||
        !(options.isAccountActive ?? ((id: string) => subjects.has(id)))(
          payload.sub,
        ) ||
        typeof payload.scope !== "string" ||
        !payload.scope.split(" ").includes(MCP_STATUS_SCOPE)
      ) {
        return {
          status: 403 as const,
          challenge: challenge("insufficient_scope"),
        };
      }
      const tokenScopes = payload.scope.split(" ");
      const scopes = [
        ...(options.filterAccountScopes?.(payload.sub, tokenScopes) ??
          tokenScopes),
      ].filter((scope) => tokenScopes.includes(scope));
      if (!scopes.includes(MCP_STATUS_SCOPE))
        return {
          status: 403 as const,
          challenge: challenge("insufficient_scope"),
        };
      return { status: 200 as const, subject: payload.sub, scopes };
    } catch {
      return { status: 401 as const, challenge: challenge("invalid_token") };
    }
  }
  return { metadata, check };
}
