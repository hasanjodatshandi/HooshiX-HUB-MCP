export type ToolAudience = "authenticated";

// Each tool declares its own audience; unknown audiences are denied.
export function toolPolicy(
  audience: unknown,
  { subject }: { subject: string },
): { kind: "allow" } | { kind: "deny" } {
  return { kind: subject && audience === "authenticated" ? "allow" : "deny" };
}
