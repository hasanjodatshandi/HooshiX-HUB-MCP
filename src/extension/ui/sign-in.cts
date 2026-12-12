import vscode = require("vscode");
import { createDeviceLogin } from "../device-login.cjs";
import type { createDeviceClient } from "../device-client.cjs";

type DeviceLoginConfig = Parameters<typeof createDeviceLogin>[0];

export async function pairInBrowser(
  connectionConfig: DeviceLoginConfig,
  device: Pick<ReturnType<typeof createDeviceClient>, "pairOAuth">,
  signal: AbortSignal,
) {
  const login = createDeviceLogin(connectionConfig);
  const session = await login.start(signal);
  const choice = await vscode.window.showInformationMessage(
    "Approve HooshiX sign-in only if the browser shows this code: " +
      session.userCode,
    { modal: true },
    "Open sign-in page",
  );
  if (!choice || signal.aborted) return;
  if (
    !(await vscode.env.openExternal(vscode.Uri.parse(session.verificationUrl)))
  )
    return;
  const token = await login.finish(session, signal);
  if (signal.aborted) return;
  // Save only the device key, never the sign-in token.
  return device.pairOAuth(token);
}
