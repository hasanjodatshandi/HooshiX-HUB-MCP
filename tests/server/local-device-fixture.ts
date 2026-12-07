import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { createPairTokenVerifier } from "../../out/server/pair-token.js";

// Test keys and tokens are created only in this process.
export async function createTestPairAuth() {
  const issuer = "https://issuer.example.invalid/realm";
  const audience = "https://hub.example.invalid/pair/oauth";
  const clientId = "test-extension";
  const keys = await generateKeyPair("ES256");
  return {
    verifyPairToken: createPairTokenVerifier({
      issuer,
      audience,
      clientId,
      resolveKey: async () => keys.publicKey,
    }),
    tokenFor(subject: string, expires = "2m") {
      return new SignJWT({ scope: "device:pair", azp: clientId })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime(expires)
        .setJti(randomUUID())
        .sign(keys.privateKey);
    },
  };
}

// Used only by the internal hub tests, not by the extension.
export function createLocalDeviceFixture(origin: string) {
  async function send(path: string, token: string) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok)
      throw new Error("Hub test request failed: " + response.status);
    return response.json();
  }

  return {
    async pair(pairToken: string) {
      const { deviceToken } = await send("/pair/oauth", pairToken);
      if (typeof deviceToken !== "string")
        throw new Error("Invalid device token");
      return deviceToken;
    },
    async poll(token: string) {
      await send("/poll", token);
    },
    disconnect(token: string) {
      return send("/disconnect", token);
    },
  };
}
