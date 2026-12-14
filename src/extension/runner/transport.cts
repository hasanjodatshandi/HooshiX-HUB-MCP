import type { Transport } from "./protocol.cjs";

export function secureRunnerTransport(
  origin: string,
  credential: string,
  withProjectProfile = false,
  onAuthorization?: (accepted: boolean) => void,
): Transport {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !/^[A-Za-z0-9_-]{43}$/.test(credential)
  )
    throw new Error("invalid_runner_connection");
  return async (route, json) => {
    const reply = await fetch(new URL("/runner/" + route, url), {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
      headers: {
        ...(withProjectProfile
          ? { "x-hooshix-runner-profile": "node-build-test-v1" }
          : {}),
        authorization: "Bearer " + credential,
        "content-type": "application/json",
      },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    if (reply.status === 401) onAuthorization?.(false);
    if (reply.ok) onAuthorization?.(true);
    if (!reply.ok && !(route === "report" && reply.status === 409))
      throw new Error("runner_transport_unavailable");
    const length = Number(reply.headers.get("content-length"));
    if (length > 4096) throw new Error("runner_response_too_large");
    const reader = reply.body?.getReader();
    if (!reader) throw new Error("runner_response_missing");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 4096) throw new Error("runner_response_too_large");
        chunks.push(Buffer.from(part.value));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  };
}
