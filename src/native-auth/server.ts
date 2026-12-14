import type { EmailActionSender } from "./domain/email-actions.js";
import express from "express";
import type { IdentityConfig } from "./config.js";
import type { IdentityKeys } from "./infrastructure/keys.js";
import type { NativeAuthStore } from "./infrastructure/sqlite-store.js";
import { AccountService } from "./application/account-service.js";
import { createDeviceTabProof } from "./oauth/device-tab-proof.js";
import { formBody } from "./presentation/http.js";
import { buildProvider } from "./oauth/provider.js";
import { panelRouter } from "./presentation/panel-router.js";
import { interactionRouter } from "./presentation/interaction-router.js";
import {
  completeDeviceLink,
  deviceViews,
} from "./presentation/device-views.js";
export function createNativeIdentity(
  cfg: IdentityConfig,
  store: NativeAuthStore,
  keys: IdentityKeys,
  extras: { emailSender?: EmailActionSender; deviceStatePath?: string } = {},
) {
  const service = new AccountService(store);
  const deviceProof = createDeviceTabProof(keys.cookieKeys[0]!);
  const provider = buildProvider(
    cfg,
    store,
    service,
    keys,
    deviceProof,
    deviceViews(cfg),
  );
  provider.use(completeDeviceLink(cfg, deviceProof));
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback");
  const oauthDiscovery = "/.well-known/oauth-authorization-server" + cfg.prefix;
  app.use((req, _res, next) => {
    if (req.method === "GET" && req.path === oauthDiscovery)
      req.url = cfg.prefix + "/.well-known/openid-configuration";
    next();
  });
  app.use(
    cfg.prefix,
    panelRouter(store, service, cfg, {
      ...extras,
      closeBrowserSession: async (req, res) => {
        const name = provider.cookieName("session");
        const { cookies } = provider.createContext(req, res);
        const opts = {
          signed: true,
          secure: cfg.secure,
          sameSite: "lax" as const,
        };
        const id = cookies.get(name, opts);
        if (id) {
          // Browser logout does not revoke offline grants or registered devices.
          await (await provider.Session.find(id))?.destroy();
        }
        cookies.set(name, null, opts);
      },
    }),
    interactionRouter(provider, service, cfg),
  );
  app.post(cfg.prefix + "/device", formBody, (req, res, next) => {
    const {
      user_code: code,
      device_tab: proof,
      confirm,
      abort,
    } = req.body ?? {};
    if (proof === undefined) {
      next();
      return;
    }
    const sessionId = provider
      .createContext(req, res)
      .cookies.get(provider.cookieName("session"), { signed: true });
    if (
      req.get("origin") !== cfg.origin ||
      !sessionId ||
      typeof code !== "string" ||
      typeof proof !== "string" ||
      !(
        (confirm === "yes" && abort === undefined) ||
        (abort === "yes" && confirm === undefined)
      ) ||
      !deviceProof.accepts(sessionId, code, proof)
    ) {
      res
        .set("Cache-Control", "no-store")
        .status(403)
        .type("text")
        .send("نشست تأیید معتبر نیست. لینک تازه را از VS Code باز کن.");
      return;
    }
    req.body = {
      user_code: code,
      xsrf: proof,
      ...(confirm ? { confirm } : { abort }),
    };
    deviceProof.run(sessionId, proof, () => next());
  });
  const callback = provider.callback();
  app.use(cfg.prefix, (req, res) => {
    void callback(req, res);
  });
  app.use((_req, res) => {
    res.sendStatus(404);
  });
  app.use(
    (
      _error: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        next(_error);
        return;
      }
      res
        .set("Cache-Control", "no-store")
        .status(400)
        .json({ error: "identity_request_failed" });
    },
  );
  return { app, provider };
}
