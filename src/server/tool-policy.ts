export type ToolAudience = "authenticated";

// Each tool declares its own audience; unknown audiences are denied.
export function toolPolicy(
  audience: unknown,
  { subject }: { subject: string },
): { kind: "allow" } | { kind: "deny" } {
  return { kind: subject && audience === "authenticated" ? "allow" : "deny" };
}

// Deployment-owned project workflow modes. File execution is not enabled here.
export type ProjectWorkflowMode = "plan" | "design";

export function isProjectPlanningMode(
  mode: unknown,
): mode is ProjectWorkflowMode {
  return mode === "plan" || mode === "design";
}
