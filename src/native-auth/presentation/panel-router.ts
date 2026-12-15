import { createElement } from "react";
import { EmailAccountService } from "../application/email-account-service.js";
import { type EmailActionSender } from "../domain/email-actions.js";
import { readOwnedDashboardDevices } from "../infrastructure/dashboard-devices.js";
import { DashboardDevices } from "./dashboard-devices.js";
import { emailAccountRouter } from "./email-account-router.js";
import { PasswordActionForm } from "./email-account-views.js";
import { Router, type Request, type Response } from "express";
import { readFileSync } from "node:fs";
import type { NativeAuthStore } from "../infrastructure/sqlite-store.js";
import type { AccountService } from "../application/account-service.js";
import {
  AccountDeletionView,
  AccountView,
  CreateAccountForm,
  LoginView,
  NoticeView,
  UsersView,
} from "./panel-views.js";
import {
  sameOrigin,
  textField,
  formBody,
  page,
  type WebOptions,
} from "./http.js";
export function panelRouter(
  store: NativeAuthStore,
  service: AccountService,
  opts: WebOptions,
  extras: {
    emailSender?: EmailActionSender;
    deviceStatePath?: string;
    closeBrowserSession: (req: Request, res: Response) => Promise<void>;
  },
) {
  const route = Router();
  const base = opts.prefix + "/console";
  const name = opts.secure ? "__Secure-hooshix_console" : "hooshix_console_dev";
  const cookie = {
    path: base,
    httpOnly: true,
    secure: opts.secure,
    sameSite: "lax" as const,
  };
  const check = sameOrigin(opts);
  const token = (req: Request) =>
    req.headers.cookie
      ?.split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(name + "="))
      ?.slice(name.length + 1);
  const user = (req: Request) => store.sessionAccount(token(req));
  const emailService = extras.emailSender
    ? new EmailAccountService(
        store,
        extras.emailSender,
        opts.origin,
        opts.prefix,
      )
    : undefined;
  route.use(emailAccountRouter(opts, user, emailService));
  const links = {
    ...(opts.allowRegistration && emailService
      ? { registration: base + "/register" }
      : {}),
    ...(emailService ? { forgotten: base + "/forgot-password" } : {}),
  };
  const stylesheet = readFileSync(
    new URL("./panel.css", import.meta.url),
    "utf8",
  );
  route.get("/console.css", (_req, res) =>
    res
      .set("Cache-Control", "public, max-age=3600")
      .type("css")
      .send(stylesheet),
  );
  route.get("/console/login", (_req, res) =>
    page(
      res,
      opts,
      "ورود به حساب",
      LoginView({
        action: base + "/login",
        ...links,
      }),
    ),
  );
  route.post("/console/login", check, formBody, async (req, res) => {
    const a = await service.login(
      req.ip ?? "local",
      textField(req.body?.email, 254),
      textField(req.body?.password),
    );
    if (!a) {
      page(
        res,
        opts,
        "ورود به حساب",
        LoginView({
          action: base + "/login",
          ...links,
          message:
            "ورود انجام نشد. اطلاعات را بررسی کن یا کمی بعد دوباره تلاش کن.",
        }),
        401,
      );
      return;
    }
    await store.closeSession(token(req));
    const s = await store.session(a.id);
    if (!s) {
      res.sendStatus(401);
      return;
    }
    res
      .cookie(name, s.token, { ...cookie, maxAge: s.maxAge })
      .redirect(303, base);
  });
  async function register(req: Request, res: Response, target: string) {
    const result = await service.register(
      req.ip ?? "local",
      textField(req.body?.email, 254),
      textField(req.body?.name, 100),
      textField(req.body?.password),
    );
    if (result === "created") {
      res.redirect(303, target);
      return;
    }
    page(
      res,
      opts,
      "ایجاد حساب انجام نشد",
      NoticeView(
        result === "rate_limited"
          ? "درخواست‌های زیادی ثبت شده است."
          : "اطلاعات فرم را بررسی کن.",
      ),
      result === "rate_limited" ? 429 : 400,
    );
  }
  route.get("/console", async (req, res) => {
    const a = await user(req);
    if (!a) {
      res.redirect(303, base + "/login");
      return;
    }
    let devices;
    try {
      devices = readOwnedDashboardDevices(
        extras.deviceStatePath,
        a,
        await store.sessionGeneration(a.id),
      );
    } catch {
      page(
        res,
        opts,
        "داشبورد هوشیکس",
        NoticeView("فهرست دستگاه‌ها فعلاً در دسترس نیست."),
        503,
      );
      return;
    }
    page(
      res,
      opts,
      "داشبورد هوشیکس",
      AccountView({
        base,
        user: a,
        devices: createElement(DashboardDevices, { devices }),
        emailVerified: await store.emailVerified(a.id),
        verifyAllowed: !!emailService,
      }),
    );
  });
  route.get("/console/change-password", async (req, res) => {
    if (!(await user(req))) {
      res.redirect(303, base + "/login");
      return;
    }
    page(
      res,
      opts,
      "تغییر رمز عبور",
      PasswordActionForm({ action: base + "/change-password", change: true }),
    );
  });
  route.post("/console/change-password", check, formBody, async (req, res) => {
    const a = await user(req);
    if (!a) {
      res.redirect(303, base + "/login");
      return;
    }
    const password = textField(req.body?.password);
    const valid =
      password === textField(req.body?.confirmation) &&
      (await store.limit("self-password-global", "all", 28, 60)) &&
      (await store.limit("self-password", a.id, 5, 300)) &&
      (await store.changeOwnPassword(
        a.id,
        textField(req.body?.current),
        password,
      ));
    if (!valid) {
      page(
        res,
        opts,
        "تغییر رمز عبور",
        NoticeView("رمز فعلی یا رمز تازه درست وارد نشده، یا باید کمی صبر کنی."),
        400,
      );
      return;
    }
    res.clearCookie(name, cookie).redirect(303, base + "/login");
  });
  route.post("/console/logout", check, async (req, res) => {
    const a = await user(req);
    if (a) await store.closeBrowserSessions(a.id);
    await store.closeSession(token(req));
    await extras.closeBrowserSession(req, res);
    res.clearCookie(name, cookie).redirect(303, base + "/login");
  });
  route.post("/console/revoke", check, async (req, res) => {
    const a = await user(req);
    if (!a) {
      res.sendStatus(401);
      return;
    }
    await store.revokeAccount(a.id);
    await extras.closeBrowserSession?.(req, res);
    res.clearCookie(name, cookie).redirect(303, base + "/login");
  });
  route.get("/console/users", async (req, res) => {
    if (!(await user(req))?.admin) {
      res.sendStatus(403);
      return;
    }
    page(
      res,
      opts,
      "کاربران هوشیکس",
      UsersView({
        base,
        users: await store.listAccounts(),
        deletionAvailable: !!extras.deviceStatePath,
        deletionRequested: req.query.deletion === "requested",
        pendingDeletions: (await store.pendingDeletions()).length,
      }),
    );
  });
  route.post("/console/users", check, formBody, async (req, res) => {
    if (!(await user(req))?.admin) {
      res.sendStatus(403);
      return;
    }
    return register(req, res, base + "/users");
  });
  route.post("/console/users/:id", check, formBody, async (req, res) => {
    const admin = await user(req);
    if (!admin?.admin) {
      res.sendStatus(403);
      return;
    }
    const raw: unknown = req.body?.scope;
    const permissions =
      typeof raw === "string"
        ? [raw]
        : Array.isArray(raw) && raw.every((x) => typeof x === "string")
          ? raw
          : [];
    try {
      await store.changePermissions(
        admin,
        textField(req.params.id, 64),
        permissions,
        req.body?.active === "1",
      );
    } catch {
      res.sendStatus(400);
      return;
    }
    res.redirect(303, base + "/users");
  });
  const showDeletion = async (id: string, res: Response, retry = false) => {
    const account = await store.account(id);
    if (!account || account.admin) {
      res.sendStatus(404);
      return;
    }
    page(
      res,
      opts,
      "حذف کاربر",
      AccountDeletionView({ base, account, retry }),
      retry ? 400 : 200,
    );
  };
  route.get("/console/users/:id/delete", async (req, res) => {
    if (!(await user(req))?.admin) {
      res.sendStatus(403);
      return;
    }
    if (!extras.deviceStatePath) {
      res.sendStatus(503);
      return;
    }
    await showDeletion(textField(req.params.id, 64), res);
  });
  route.post("/console/users/:id/delete", check, formBody, async (req, res) => {
    const admin = await user(req);
    if (!admin?.admin) {
      res.sendStatus(403);
      return;
    }
    if (!extras.deviceStatePath) {
      res.sendStatus(503);
      return;
    }
    const id = textField(req.params.id, 64);
    const result = await store.deleteAccount(
      admin,
      id,
      textField(req.body?.confirmation, 254),
    );
    if (result === "queued") {
      res.redirect(303, base + "/users?deletion=requested");
    } else if (result === "confirmation") {
      await showDeletion(id, res, true);
    } else {
      res.sendStatus(result === "forbidden" ? 403 : 404);
    }
  });
  return route;
}
