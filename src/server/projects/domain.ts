export type Memory = {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
};
export type MemorySummary = Omit<Memory, "content">;
export type VersionedMemory = Memory & { revision: number };

export type Project = {
  id: string;
  name: string;
  goal: string;
  revision: number;
  createdAt: number;
  archivedAt?: number;
};

export type Task = {
  id: string;
  title: string;
  status: TaskStatus;
  dependencyTaskId: string | null;
  updatedAt: number;
};

export type TaskStatus = "todo" | "doing" | "blocked" | "done";
export type ProjectState = "active" | "archived" | "all";

export type Checkpoint = {
  id: string;
  revision: number;
  summary: string;
  nextStep: string;
  decisions: string[];
  blockers: string[];
  savedAt: number;
};

export type ProjectWorkspaceMode = "plan" | "design" | "execute";

export type ProjectWorkspaceBinding = {
  projectId: string;
  deviceBindingId: string;
  folderGrantId: string;
};

export function checkedText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    Buffer.byteLength(value, "utf8") <= maxBytes
  );
}
