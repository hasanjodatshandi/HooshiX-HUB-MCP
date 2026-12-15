import { terminalJobName } from "../../shared/terminal.cjs";

// The queue transports only a name and input. Validation stays in the operation definition.
export type DeviceJobResult = Record<string, unknown>;
export type DeviceOperation<Result extends DeviceJobResult = DeviceJobResult> =
  {
    name: string;
    input: Record<string, unknown>;
    journalInput?: Record<string, unknown>; // Safe substitute for sensitive request data on disk.
    parseResult(payload: unknown): Result | undefined;
  };
export type DeviceJobStatus = "queued" | "running" | "complete" | "failed";

export function finishedJobStatus(
  operation: string | undefined,
  result: DeviceJobResult,
) {
  const failed =
    "error" in result ||
    (operation === terminalJobName &&
      (result.timedOut === true || result.exitCode !== 0));
  return failed ? "failed" : "complete";
}

export type DeviceJobStore = {
  add(
    id: string,
    account: string,
    operation: DeviceOperation,
    background: boolean,
    timeoutMs: number,
    device?: string,
  ): Promise<boolean>;
  dispatch(id: string): Promise<boolean>;
  finish(
    id: string,
    result: DeviceJobResult,
    background: boolean,
    operation?: string,
  ): Promise<boolean>;
  result(
    account: string,
    id: string,
  ): Promise<
    | ({ operation: string } & (
        | { status: "queued" | "running" }
        | { status: "complete" | "failed"; result: DeviceJobResult }
      ))
    | undefined
  >;
  ready(
    account: string,
  ): Promise<{ jobId: string; operation: string; status: DeviceJobStatus }[]>;
  listBackground(
    account: string,
    before?: string,
    device?: string,
  ): Promise<{ jobId: string; operation: string; status: DeviceJobStatus }[]>;
  removeFinished(
    account: string,
    id: string,
    device?: string,
  ): Promise<boolean>;
  prune(): Promise<void>;
  purgeAccount(account: string): Promise<void>;
  close(): Promise<void>;
};
