import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Configuration } from "oidc-provider";
export type IdentityKeys = {
  jwks: NonNullable<Configuration["jwks"]>;
  cookieKeys: string[];
};
function path(dir: string) {
  return join(dir, "keys.json");
}
export function generateIdentityKeys(directory: string) {
  const key = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  }).privateKey.export({ format: "jwk" });
  const secret = {
    jwks: {
      keys: [
        {
          ...key,
          kid: randomBytes(12).toString("base64url"),
          alg: "ES256",
          use: "sig",
        },
      ],
    },
    cookieKeys: [randomBytes(48).toString("base64url")],
  };
  writeFileSync(path(directory), JSON.stringify(secret), {
    flag: "wx",
    mode: 0o600,
  });
}
export function readIdentityKeys(directory: string): IdentityKeys {
  const f = path(directory);
  const mode = lstatSync(f);
  if (!mode.isFile() || (mode.mode & 0o077) !== 0)
    throw new Error("Identity key state must be a private regular file (0600)");
  const keys = JSON.parse(readFileSync(f, "utf8")) as IdentityKeys;
  if (
    !keys.jwks?.keys?.length ||
    !keys.cookieKeys?.length ||
    keys.cookieKeys.some((k) => typeof k !== "string" || k.length < 54)
  )
    throw new Error("Invalid identity key state");
  return keys;
}
