import type vscode = require("vscode");
import { createExtensionSession } from "./extension/activate.cjs";

const connectionConfig = require("./connection-config.json") as Parameters<
  typeof createExtensionSession
>[1];
let session: ReturnType<typeof createExtensionSession> | undefined;

export async function activate(context: vscode.ExtensionContext) {
  session?.stop();
  session = createExtensionSession(context, connectionConfig);
  await session.restore();
}

export function deactivate() {
  session?.stop();
  session = undefined;
}
