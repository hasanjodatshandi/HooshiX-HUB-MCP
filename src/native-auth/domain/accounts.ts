import {
  MCP_STATUS_SCOPE,
  MCP_FILES_READ_SCOPE,
  MCP_FILES_LIST_SCOPE,
  MCP_FILES_WRITE_SCOPE,
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_DELETE_SCOPE,
  MCP_TERMINAL_SCOPE,
  MCP_RUNNER_RUN,
  MCP_PROJECTS_READ,
  MCP_PROJECTS_WRITE,
} from "../../mcp-access.js";

export const DEVICE_PAIR = "device:pair";
export const MCP_SCOPES = [
  MCP_STATUS_SCOPE,
  MCP_FILES_READ_SCOPE,
  MCP_FILES_LIST_SCOPE,
  MCP_FILES_WRITE_SCOPE,
  MCP_FILES_EDIT_SCOPE,
  MCP_FILES_DELETE_SCOPE,
  MCP_TERMINAL_SCOPE,
  MCP_RUNNER_RUN,
  MCP_PROJECTS_READ,
  MCP_PROJECTS_WRITE,
] as const;
export const ACCOUNT_SCOPES = [...MCP_SCOPES, DEVICE_PAIR] as const;

export type Account = {
  id: string;
  email: string;
  name: string;
  admin: boolean;
  active: boolean;
  permissions: string[];
};
export const defaultPermissions: readonly string[] = [MCP_STATUS_SCOPE];
export const normalizeEmail = (s: string) => s.trim().toLowerCase();
export function accountInput(email: string, name: string, password: string) {
  email = normalizeEmail(email);
  name = name.trim();
  if (
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    name.length < 1 ||
    name.length > 100 ||
    password.length < 12 ||
    Buffer.byteLength(password) > 256
  )
    throw new Error("Invalid account input");
  return { email, name, password };
}
export function normalizedPermissions(values: string[]) {
  if (values.some((x) => !(ACCOUNT_SCOPES as readonly string[]).includes(x)))
    throw new Error("Invalid permissions");
  return [...new Set(values)];
}
