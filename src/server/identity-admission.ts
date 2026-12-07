import type { Express } from "express";
import {
  clientRateKey,
  createRateLimiter,
  replyRateLimited,
} from "./rate-limit.js";

/**
 * Caddy uses these internal routes to check rate limits before forwarding to Keycloak.
 * Registration, browser sign-in, and token requests each have separate per-client
 * and overall limits. A 204 lets Caddy forward the request; a 429 stops it.
 * These checks count requests; they do not validate passwords or tokens.
 */
export function attachIdentityAdmission(app: Express) {
  function guard(path: string, globalLimit: number, perClientLimit: number) {
    const all = createRateLimiter(globalLimit, 60_000, 1);
    const perClient = createRateLimiter(perClientLimit);
    app.get("/internal/identity-admission/" + path, (req, res) => {
      const retry = perClient(clientRateKey(req)) || all("all");
      if (retry) return replyRateLimited(res, retry);
      res.set("Cache-Control", "no-store").status(204).end();
    });
  }
  guard("registration", 150, 12);
  guard("browser", 1200, 100);
  guard("token", 3500, 300);
}
