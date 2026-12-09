export type RunnerObservation =
  | { kind: "unreachable" }
  | { kind: "stopped" }
  | { kind: "running"; activeJobs: number };

export type BackgroundRunnerMode =
  | "disabled"
  | "draining"
  | "stopping"
  | "starting"
  | "ready"
  | "unconfirmed";

export type BackgroundRunnerDecision = {
  mode: BackgroundRunnerMode;
  canClaim: boolean;
  shouldStop: boolean;
};

// Use only a fresh local observation. Unreachable never means stopped.
export function backgroundRunnerPolicy(
  enabled: boolean,
  observation: RunnerObservation,
): BackgroundRunnerDecision {
  if (
    observation.kind === "unreachable" ||
    (observation.kind === "running" &&
      (!Number.isSafeInteger(observation.activeJobs) ||
        observation.activeJobs < 0))
  )
    return { mode: "unconfirmed", canClaim: false, shouldStop: false };

  if (observation.kind === "stopped")
    return {
      mode: enabled ? "starting" : "disabled",
      canClaim: false,
      shouldStop: false,
    };

  if (enabled) return { mode: "ready", canClaim: true, shouldStop: false };

  // After disabling, keep in-flight work alive and never claim new work.
  if (observation.activeJobs > 0)
    return { mode: "draining", canClaim: false, shouldStop: false };

  return { mode: "stopping", canClaim: false, shouldStop: true };
}
