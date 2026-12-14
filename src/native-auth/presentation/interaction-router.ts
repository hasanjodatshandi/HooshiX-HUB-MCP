import { Router } from "express";
import type Provider from "oidc-provider";
import type { IdentityConfig } from "../config.js";
import type { AccountService } from "../application/account-service.js";
import { consentGrant, displayedPermissions } from "../oauth/grants.js";
import { ConsentView, LoginView, NoticeView } from "./panel-views.js";
import { formBody, page, sameOrigin, textField } from "./http.js";
export function interactionRouter(
  provider: Provider,
  service: AccountService,
  cfg: IdentityConfig,
) {
  const router = Router();
  router.get("/interaction/:uid", async (req, res) => {
    const details = await provider.interactionDetails(req, res);
    if (details.uid !== req.params.uid) {
      res.sendStatus(400);
      return;
    }
    const action =
      cfg.prefix + "/interaction/" + encodeURIComponent(details.uid);
    if (details.prompt.name === "login") {
      page(res, cfg, "ورود برای اتصال", LoginView({ action }));
      return;
    }
    if (details.prompt.name === "consent") {
      const a = details.session?.accountId
        ? await service.account(details.session.accountId)
        : undefined;
      if (!a?.active) {
        res.sendStatus(403);
        return;
      }
      const client = String(details.params.client_id);
      page(
        res,
        cfg,
        "تأیید دسترسی",
        ConsentView({
          action,
          client,
          scopes: displayedPermissions(details, cfg, a),
        }),
      );
      return;
    }
    page(
      res,
      cfg,
      "درخواست پشتیبانی نمی‌شود",
      NoticeView("برای ادامه دوباره اتصال را از ابزار درخواست‌کننده آغاز کن."),
      400,
    );
  });
  router.post(
    "/interaction/:uid",
    sameOrigin(cfg),
    formBody,
    async (req, res) => {
      const details = await provider.interactionDetails(req, res);
      if (details.uid !== req.params.uid) {
        res.sendStatus(400);
        return;
      }
      if (details.prompt.name === "login") {
        const a = await service.login(
          req.ip ?? "local",
          textField(req.body?.email, 254),
          textField(req.body?.password),
        );
        if (!a) {
          page(
            res,
            cfg,
            "ورود برای اتصال",
            LoginView({
              action:
                cfg.prefix + "/interaction/" + encodeURIComponent(details.uid),
              message: "ورود انجام نشد.",
            }),
            401,
          );
          return;
        }
        await provider.interactionFinished(
          req,
          res,
          { login: { accountId: a.id } },
          { mergeWithLastSubmission: false },
        );
        return;
      }
      if (details.prompt.name !== "consent") {
        res.sendStatus(400);
        return;
      }
      const a = details.session?.accountId
        ? await service.account(details.session.accountId)
        : undefined;
      if (req.body?.choice !== "allow" || !a?.active) {
        await provider.interactionFinished(
          req,
          res,
          { error: "access_denied" },
          { mergeWithLastSubmission: false },
        );
        return;
      }
      const grantId = await consentGrant(provider, details, cfg, a);
      await provider.interactionFinished(
        req,
        res,
        { consent: { grantId } },
        { mergeWithLastSubmission: true },
      );
    },
  );
  return router;
}
