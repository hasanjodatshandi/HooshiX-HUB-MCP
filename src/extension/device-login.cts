import { setTimeout as sleep } from "node:timers/promises";

type Session = {
  deviceCode: string;
  tokenUrl: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
  expiresAt: number;
};
type LoginOptions = {
  issuer: string;
  clientId: string;
  discoverEndpoints?: boolean;
  fetcher?: typeof fetch;
  wait?: typeof sleep;
  now?: () => number;
  timeoutSignal?: (ms: number) => AbortSignal;
};

export function createDeviceLogin({
  issuer,
  clientId,
  discoverEndpoints = false,
  fetcher = fetch,
  wait = sleep,
  now = Date.now,
  timeoutSignal = AbortSignal.timeout,
}: LoginOptions) {
  const base = new URL(issuer);
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    issuer !== base.href ||
    issuer.endsWith("/") ||
    !/^[a-zA-Z0-9._-]{3,100}$/.test(clientId)
  )
    throw new Error("Invalid configured identity issuer or client");
  function validatedUrl(value: string) {
    const url = new URL(value);
    if (
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith(base.pathname + "/")
    )
      throw new Error("URL outside configured issuer");
    return url.href;
  }
  async function send(
    url: string,
    entries: Record<string, string>,
    signal?: AbortSignal,
  ) {
    const deadline = timeoutSignal(8000);
    const res = await fetcher(validatedUrl(url), {
      method: "POST",
      redirect: "error",
      body: new URLSearchParams(entries),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const data: unknown = await res.json();
    if (!data || typeof data !== "object")
      throw new Error("Invalid OAuth response");
    return { ok: res.ok, data: data as Record<string, unknown> };
  }
  const short = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 8192;
  async function start(signal?: AbortSignal): Promise<Session> {
    let deviceUrl = issuer + "/protocol/openid-connect/auth/device";
    let tokenUrl = issuer + "/protocol/openid-connect/token";
    // Native issuers do not provide the legacy Keycloak endpoint paths.
    if (discoverEndpoints || base.pathname.endsWith("/oauth")) {
      const deadline = timeoutSignal(8000);
      const response = await fetcher(
        issuer + "/.well-known/openid-configuration",
        {
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        },
      );
      if (!response.ok) throw new Error("Identity discovery failed");
      const data: unknown = await response.json();
      if (
        !data ||
        typeof data !== "object" ||
        !("issuer" in data) ||
        data.issuer !== issuer ||
        !("device_authorization_endpoint" in data) ||
        typeof data.device_authorization_endpoint !== "string" ||
        !("token_endpoint" in data) ||
        typeof data.token_endpoint !== "string"
      )
        throw new Error("Invalid identity discovery");
      deviceUrl = validatedUrl(data.device_authorization_endpoint);
      tokenUrl = validatedUrl(data.token_endpoint);
    }
    const { ok, data } = await send(
      deviceUrl,
      { client_id: clientId, scope: "device:pair" },
      signal,
    );
    const { device_code, user_code, expires_in } = data;
    if (
      !ok ||
      !short(device_code) ||
      typeof user_code !== "string" ||
      !/^[A-Z0-9-]{4,24}$/.test(user_code) ||
      typeof expires_in !== "number" ||
      !Number.isInteger(expires_in) ||
      expires_in < 1 ||
      expires_in > 900
    )
      throw new Error("Invalid device authorization response");
    const period = data.interval ?? 5,
      browser = data.verification_uri_complete ?? data.verification_uri;
    if (
      typeof period !== "number" ||
      !Number.isInteger(period) ||
      period < 1 ||
      period > 60
    )
      throw new Error("Invalid poll interval");
    if (typeof browser !== "string")
      throw new Error("Invalid verification URL");
    return {
      deviceCode: device_code,
      tokenUrl,
      userCode: user_code,
      verificationUrl: validatedUrl(browser),
      intervalMs: period * 1000,
      expiresAt: now() + expires_in * 1000,
    };
  }
  async function finish(session: Session, signal?: AbortSignal) {
    let period = session.intervalMs;
    while (now() + period < session.expiresAt) {
      await wait(period, undefined, signal ? { signal } : {});
      if (now() >= session.expiresAt) break;
      let result;
      try {
        result = await send(
          session.tokenUrl,
          {
            client_id: clientId,
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: session.deviceCode,
          },
          signal,
        );
      } catch (error) {
        if (!(error instanceof Error && error.name === "TimeoutError"))
          throw error;
        period *= 2;
        continue;
      }
      const { ok, data } = result;
      if (
        ok &&
        short(data.access_token) &&
        typeof data.token_type === "string" &&
        /^bearer$/i.test(data.token_type)
      )
        return data.access_token; // Do not retain the password or refresh token.
      if (!ok && data.error === "authorization_pending") continue;
      if (!ok && data.error === "slow_down") {
        period += 5000;
        continue;
      }
      const allowed = [
        "access_denied",
        "expired_token",
        "invalid_grant",
        "invalid_client",
        "invalid_scope",
        "invalid_request",
      ];
      const reason =
        typeof data.error === "string" && allowed.includes(data.error)
          ? data.error
          : "token_rejected";
      throw new Error("Device OAuth: " + reason);
    }
    throw new Error("Device OAuth: local_expiry");
  }
  return { start, finish };
}
