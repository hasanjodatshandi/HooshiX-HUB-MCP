export const jobId =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const operation = "validate_sample_data";
export const profile = "node_build_test_v1";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export type NodeTask = { projectId: string; folderGrantId: string };
export type Poll = {
  id: string;
  status: "queued" | "running";
  cancelRequested?: true;
} & (
  | { operation: typeof operation }
  | { operation: typeof profile; input: NodeTask }
);
export type RunProfile = (
  input: NodeTask,
  signal: AbortSignal,
) => Promise<{
  status: "complete" | "failed" | "interrupted";
  percent: 0 | 100;
  output: string;
}>;

export function parseJobs(value: unknown, withProfile: boolean): Poll[] {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !("jobs" in value) ||
    !Array.isArray(value.jobs) ||
    value.jobs.length > 8
  )
    throw new Error("invalid_runner_jobs");
  return value.jobs.map((item: unknown) => {
    if (!item || typeof item !== "object")
      throw new Error("invalid_runner_job");
    const job = item as Record<string, unknown>;
    const { id, status, cancelRequested, input } = job;
    if (
      typeof id !== "string" ||
      !jobId.test(id) ||
      (status !== "queued" && status !== "running") ||
      ("cancelRequested" in job && cancelRequested !== true)
    )
      throw new Error("invalid_runner_job");
    const base = {
      id,
      status,
      ...(cancelRequested === true ? { cancelRequested: true as const } : {}),
    };
    const expected = 3 + (cancelRequested === true ? 1 : 0);
    if (
      Object.keys(job).length === expected &&
      job.operation === operation &&
      !("input" in job)
    )
      return { ...base, status, operation };
    if (
      withProfile &&
      Object.keys(job).length === expected + 1 &&
      job.operation === profile &&
      input &&
      typeof input === "object"
    ) {
      const { projectId, folderGrantId } = input as Record<string, unknown>;
      if (
        Object.keys(input).length === 2 &&
        typeof projectId === "string" &&
        uuid.test(projectId) &&
        typeof folderGrantId === "string" &&
        uuid.test(folderGrantId)
      )
        return {
          ...base,
          status,
          operation: profile,
          input: { projectId, folderGrantId },
        };
    }
    throw new Error("invalid_runner_job");
  });
}
export type Transport = (
  route: "poll" | "report",
  json?: object,
) => Promise<unknown>;
export type State =
  | "running"
  | "complete"
  | "failed"
  | "interrupted"
  | "cancelled";
export type Update = {
  id: string;
  status: State;
  seq: number;
  percent: number;
  output: string;
};
