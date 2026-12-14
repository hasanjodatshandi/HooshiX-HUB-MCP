type PairOptions = {
  issuer: string;
  audience: string;
  clientId: string;
  resolveKey: JWTVerifyGetKey;
  claimPairToken?: (id: string, expires: number, now: number) => boolean;
  isTokenCurrent?: (id: string, generation: unknown) => boolean;
};
export type PairAuthorization =
  | string
  | { account: string; generation: number };

import { jwtVerify, type JWTVerifyGetKey } from "jose";

/**
 * Builds a verifier for the VS Code extension's device-pairing token.
 * Checks the signature, issuer, audience, client ID, expiration, five-minute age limit,
 * and device:pair scope. Records the token ID so the same token cannot be accepted twice.
 * Returns the account ID on success or null on rejection. Does not enroll the device.
 */
export function createPairTokenVerifier({
  issuer,
  audience,
  clientId,
  resolveKey,
  claimPairToken,
  isTokenCurrent,
}: PairOptions) {
  const claimed = new Map<string, number>();
  return async function verify(token: string) {
    try {
      const { payload } = await jwtVerify(token, resolveKey, {
        issuer,
        audience,
        typ: "at+jwt",
        algorithms: ["ES256"],
        requiredClaims: ["iss", "aud", "sub", "iat", "exp", "jti"],
        maxTokenAge: "5m",
      });
      if (
        payload.azp !== clientId ||
        payload.aud !== audience ||
        typeof payload.sub !== "string" ||
        typeof payload.jti !== "string" ||
        typeof payload.exp !== "number" ||
        typeof payload.iat !== "number" ||
        typeof payload.scope !== "string" ||
        !payload.scope.split(" ").includes("device:pair")
      )
        return null;
      const generation = payload.session_generation ?? 0;
      if (
        isTokenCurrent &&
        (typeof generation !== "number" ||
          !Number.isSafeInteger(generation) ||
          generation < 0 ||
          !isTokenCurrent(payload.sub, generation))
      )
        return null;
      const authorization: PairAuthorization =
        isTokenCurrent && typeof generation === "number"
          ? { account: payload.sub, generation }
          : payload.sub;
      const now = Math.floor(Date.now() / 1000);
      // Replay protection only needs to cover the time we can accept the token.
      const expiresAt = Math.min(payload.exp, payload.iat + 300);
      if (claimPairToken)
        return claimPairToken(payload.jti, expiresAt, now)
          ? authorization
          : null;
      for (const [id, expires] of claimed)
        if (expires <= now) claimed.delete(id);
      if (claimed.has(payload.jti)) return null;
      claimed.set(payload.jti, expiresAt);
      return authorization;
    } catch {
      return null;
    }
  };
}
