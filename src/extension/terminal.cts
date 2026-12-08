import { listApprovedDirectory } from "./directory-lister.cjs";
import { formatJobLog } from "./job-log.cjs";
import type { ListFilesResult } from "./list-files-rules.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";

export type TerminalResult =
  | ListFilesResult
  | { error: "unsupported_command" };

/** Validates the message shape without interpreting or normalizing the text. */
export function parseTerminalText(raw: unknown) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Object.keys(raw).length !== 1 ||
    !Object.hasOwn(raw, "cmd")
  )
    return undefined;
  const { cmd } = raw as { cmd: unknown };
  return typeof cmd === "string" &&
    cmd.length > 0 &&
    Buffer.byteLength(cmd) <= Number.MAX_SAFE_INTEGER
    ? { cmd }
    : undefined;
}

export const terminalLsDeviceJob: DeviceJobHandler = {
  name: "terminal_command",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, context) {
    if (!context.workFolder) return undefined;
    const started = Date.now();
    const log = (label: string, elapsed?: number) =>
      context.log(
        formatJobLog(
          "terminal_command",
          label,
          job.id,
          "cmd",
          "",
          undefined,
          elapsed,
        ),
      );
    log("Request received from ChatGPT via the hub");
    const result = await listApprovedDirectory(
      context.workFolder,
      { path: "." },
      context.canWrite ?? (() => false),
    );
    log(
      "error" in result
        ? "Listing failed: " + result.error
        : "Listed approved directory",
      Date.now() - started,
    );
    return {
      result,
      delivery(stage) {
        log(
          stage === "sent"
            ? "Result accepted by the hub for ChatGPT"
            : stage === "not_sent"
              ? "Result not sent"
              : "Hub did not confirm receipt of result",
        );
      },
    };
  },
};
