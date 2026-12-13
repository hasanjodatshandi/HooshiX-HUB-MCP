import { publicDeviceId } from "../../devices/domain.js";
import type { ToolContext } from "../register-tools.js";
// Resolve names conservatively; a partial page cannot prove uniqueness.
export function matchProject<T extends { id: string; name: string }>(
  query: string,
  projects: T[],
  nextCursor: string | null,
) {
  if (nextCursor) return { kind: "ambiguous", choices: projects } as const;
  const exact = projects.filter(
    ({ name }) => name.trim().toLowerCase() === query.trim().toLowerCase(),
  );
  const choices = exact.length ? exact : projects;
  if (choices.length === 0) return { kind: "not_found" } as const;
  if (choices.length === 1)
    return { kind: "matched", project: choices[0]! } as const;
  return { kind: "ambiguous", choices } as const;
}

export async function projectDeviceDetails(
  subject: string,
  services: ToolContext["services"],
  projectIds: string[],
) {
  const devices = new Map(
    (services.hub?.listDevices?.(subject) ?? []).map((device) => [
      device.device_id,
      device,
    ]),
  );
  const rows =
    (await services.projects?.projectDevices(subject, projectIds)) ?? [];
  return (projectId: string) =>
    rows
      .filter((row) => row.projectId === projectId)
      .map((row) => {
        const device = devices.get(publicDeviceId(row.deviceId));
        return {
          device_id: device?.device_id ?? row.deviceId,
          linked: row.linked,
          createdHere: row.createdHere,
          ...(device ? { name: device.name, state: device.state } : {}),
        };
      });
}
