import { win32 as path } from "node:path";

const sidPattern = /^S-1-5-(?:\d+-){1,13}\d+$/;
const executablePath = /^[A-Za-z]:\\[^\u0000-\u001f"<>|*?%]*$/u;

function windowsPath(value: string) {
  if (
    !executablePath.test(value) ||
    path.normalize(value) !== value ||
    value.endsWith("\\")
  )
    throw new Error("invalid_runner_path");
  return value;
}

function xml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[c]!,
  );
}

export const windowsRunnerLauncher = "hooshix-runner-launcher.exe";

export function windowsRunnerTask(
  sid: string,
  executable: string,
  storage: string,
  legacy = false,
) {
  if (!sidPattern.test(sid)) throw new Error("invalid_windows_sid");
  const node = windowsPath(executable);
  if (path.basename(node).toLowerCase() !== "node.exe")
    throw new Error("not_node");
  const root = windowsPath(storage);
  const name = "HooshiX.BackgroundRunner." + sid;
  const command = xml(legacy ? node : path.join(root, windowsRunnerLauncher));
  const argumentsValue = xml(
    legacy
      ? '"' +
          path.join(root, "background-runner-agent.cjs") +
          '" "' +
          path.join(root, "heartbeat.json") +
          '"'
      : '"' + node + '"',
  );
  return {
    name,
    command,
    argumentsValue,
    // Keep the worker bound to the current desktop user; do not request elevation.
    definition: [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      "<RegistrationInfo><Description>HooshiX Background Runner</Description></RegistrationInfo>",
      "<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>" +
        sid +
        "</UserId></LogonTrigger></Triggers>",
      '<Principals><Principal id="HooshiXOwner"><UserId>' +
        sid +
        "</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>",
      // Enable the task only after the worker and its dependencies are installed.
      "<Settings><Enabled>false</Enabled><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "<StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>",
      '<Actions Context="HooshiXOwner"><Exec><Command>' +
        command +
        "</Command><Arguments>" +
        argumentsValue +
        "</Arguments></Exec></Actions></Task>",
    ].join("\r\n"),
  };
}
