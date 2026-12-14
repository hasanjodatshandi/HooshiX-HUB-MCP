import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";

type Confirmation = { sessionId: string; proof: string };

export function createDeviceTabProof(key: string) {
  const request = new AsyncLocalStorage<Confirmation>();
  const mac = (sessionId: string, code: string, expiry: number) =>
    createHmac("sha256", key)
      .update(
        JSON.stringify([
          "hooshix-native-device-confirm",
          sessionId,
          code,
          expiry,
        ]),
      )
      .digest("base64url");
  return {
    issue(sessionId: string, code: string) {
      const expiry = Math.floor(Date.now() / 1000) + 600;
      return expiry + "." + mac(sessionId, code, expiry);
    },
    accepts(sessionId: string, code: string, proof: string) {
      if (
        !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) ||
        !/^\d{10}\.[A-Za-z0-9_-]{43}$/.test(proof)
      )
        return false;
      const [expiry, signature] = proof.split(".");
      const until = Number(expiry);
      const now = Math.floor(Date.now() / 1000);
      if (until <= now || until > now + 600) return false;
      const expected = mac(sessionId, code, until);
      return timingSafeEqual(Buffer.from(signature!), Buffer.from(expected));
    },
    run(sessionId: string, proof: string, next: () => void) {
      request.run({ sessionId, proof }, next);
    },
    forSession(sessionId: string) {
      const current = request.getStore();
      return current?.sessionId === sessionId ? current.proof : undefined;
    },
  };
}

export type DeviceTabProof = ReturnType<typeof createDeviceTabProof>;
