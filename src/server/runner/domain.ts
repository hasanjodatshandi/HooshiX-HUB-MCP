export type RunnerProject = { projectId: string; folderGrantId: string };
type Terminal = "complete" | "failed" | "cancelled" | "interrupted";
export type RunnerStatus = "queued" | "running" | Terminal;
export type RunnerJob = {
  id: string;
  status: RunnerStatus;
  seq: number;
  percent: number | null;
  output: string | null;
};
export type RunnerReport = Omit<RunnerJob, "id">;
export type RunnerIdentity = { account: string; device: string };
