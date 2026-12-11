/**
 * Local per-operation confirmation dialogs for tool calls are disabled.
 * Requests are still authorized by the trusted workspace, the linked Execute
 * folder grant, request expiry, and the hub scopes; only the VS Code prompt is
 * skipped so an approved connection can work while nobody is at the device.
 */
export function localApprovalRequired() {
  return false;
}
