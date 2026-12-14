import { isIP } from "node:net";
import { resolve } from "node:path";
import { homedir } from "node:os";
export type IdentityConfig = {
  origin: string;
  prefix: string;
  issuer: string;
  port: number;
  dataDir: string;
  secure: boolean;
  allowRegistration: boolean;
  chatGptRedirects: string[];
  approvalRedirects: string[];
};
export function readIdentityConfig(
  env: NodeJS.ProcessEnv = process.env,
): IdentityConfig {
  const mode =
    env.HOOSHIX_NATIVE_AUTH_MODE ??
    (env.NODE_ENV === "production" ? "production" : "development");
  if (mode !== "production" && mode !== "development")
    throw new Error("Unsupported identity mode");
  if (env.NODE_ENV === "production" && mode !== "production")
    throw new Error("Explicit production identity mode cannot be overridden");
  const origin = env.HOOSHIX_NATIVE_AUTH_ORIGIN ?? "http://127.0.0.1:46931";
  const u = new URL(origin);
  const secure = u.protocol === "https:";
  if (
    mode === "production" &&
    (!env.HOOSHIX_NATIVE_AUTH_ORIGIN ||
      !secure ||
      isIP(u.hostname.replace(/^\[|\]$/g, "")) !== 0 ||
      !u.hostname.includes(".") ||
      /\.(localhost|local|test|invalid)$/i.test(u.hostname))
  )
    throw new Error(
      "Native identity production requires an explicit public HTTPS origin",
    );
  if (
    u.origin !== origin ||
    (!secure && (u.protocol !== "http:" || u.hostname !== "127.0.0.1"))
  )
    throw new Error(
      "Identity origin must be canonical HTTPS or local IPv4 loopback",
    );
  const port = Number(env.HOOSHIX_NATIVE_AUTH_PORT ?? 46931);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid identity port");
  const prefix = "/oauth";
  function redirects(raw: string | undefined, origins: string[]) {
    if (!raw?.trim()) return [];
    const values = raw.split(",").map((x) => x.trim());
    if (values.length > 12 || new Set(values).size !== values.length)
      throw new Error("Invalid registered callbacks");
    return values.map((value) => {
      const url = new URL(value);
      if (
        !origins.includes(url.origin) ||
        url.href !== value ||
        url.username ||
        url.password ||
        url.hash ||
        url.search ||
        url.pathname === "/"
      )
        throw new Error("Invalid registered callback");
      return value;
    });
  }
  const chatGptRedirects = redirects(env.HOOSHIX_NATIVE_CHATGPT_REDIRECTS, [
    "https://chatgpt.com",
    "https://chat.openai.com",
    ...(!secure ? [origin] : []),
  ]);
  const approvalRedirects = redirects(env.HOOSHIX_NATIVE_APPROVAL_REDIRECTS, [
    origin,
  ]);
  if (secure && !env.HOOSHIX_NATIVE_AUTH_STATE_DIR)
    throw new Error("Set a dedicated private native identity state directory");
  return {
    origin,
    prefix,
    issuer: origin + prefix,
    port,
    secure,
    dataDir: resolve(
      env.HOOSHIX_NATIVE_AUTH_STATE_DIR ??
        resolve(homedir(), ".local", "state", "hooshix", "native-auth-preview"),
    ),
    allowRegistration: env.HOOSHIX_NATIVE_AUTH_PUBLIC_REGISTRATION === "1",
    chatGptRedirects,
    approvalRedirects,
  };
}
