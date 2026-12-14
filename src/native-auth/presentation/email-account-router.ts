import { Router, type Request } from "express";
import type { Account } from "../domain/accounts.js";
import { type EmailAction, validEmailTicket } from "../domain/email-actions.js";
import type { EmailAccountService } from "../application/email-account-service.js";
import {
  formBody,
  page,
  sameOrigin,
  textField,
  type WebOptions,
} from "./http.js";
import { NoticeView } from "./panel-views.js";
import { EmailRequestForm, PasswordActionForm } from "./email-account-views.js";

export function emailAccountRouter(
  opts: WebOptions,
  account: (req: Request) => Promise<Account | undefined>,
  mail?: EmailAccountService,
) {
  const route = Router();
  if (!mail) return route;
  const base = opts.prefix + "/console";
  const check = sameOrigin(opts);
  const defer = (work: () => Promise<unknown>) => {
    void work().catch(() =>
      console.error("Native account email request failed"),
    );
  };
  if (opts.allowRegistration) {
    route.get("/console/register", (_req, res) => {
      page(
        res,
        opts,
        "ثبت‌نام در هوشیکس",
        EmailRequestForm({ action: base + "/register", signup: true }),
      );
    });
    route.post("/console/register", check, formBody, (req, res) => {
      const ip = req.ip ?? "local",
        email = textField(req.body?.email, 254);
      const name = textField(req.body?.name, 100);
      page(
        res,
        opts,
        "ایمیل را بررسی کن",
        NoticeView(
          "اگر نشانی واردشده قابل ثبت‌نام باشد، لینک تأیید ایمیل را دریافت می‌کنی. رمز را بعد از باز کردن لینک می‌سازی.",
        ),
      );
      defer(() => mail.request("signup", ip, email, name));
    });
  }
  route.get("/console/forgot-password", (_req, res) => {
    page(
      res,
      opts,
      "فراموشی رمز عبور",
      EmailRequestForm({ action: base + "/forgot-password" }),
    );
  });
  route.post("/console/forgot-password", check, formBody, (req, res) => {
    const ip = req.ip ?? "local",
      email = textField(req.body?.email, 254);
    page(
      res,
      opts,
      "ایمیل را بررسی کن",
      NoticeView(
        "اگر این نشانی متعلق به حساب فعالی با ایمیل تأییدشده باشد، لینک بازیابی فرستاده می‌شود.",
      ),
    );
    defer(() => mail.request("reset", ip, email));
  });
  route.post("/console/verify-email/request", check, async (req, res) => {
    const a = await account(req);
    if (!a) {
      res.redirect(303, base + "/login");
      return;
    }
    const ip = req.ip ?? "local";
    page(
      res,
      opts,
      "ایمیل را بررسی کن",
      NoticeView(
        "اگر ایمیل حساب هنوز تأیید نشده باشد، لینک تأیید را دریافت می‌کنی.",
      ),
    );
    defer(() => mail.request("verify", ip, a.email, "", a.id));
  });

  for (const [kind, suffix, title] of [
    ["signup", "/complete-registration", "تکمیل ثبت‌نام"],
    ["verify", "/verify-email", "تأیید ایمیل"],
    ["reset", "/reset-password", "ساخت رمز تازه"],
  ] as const satisfies readonly (readonly [EmailAction, string, string])[]) {
    if (kind === "signup" && !opts.allowRegistration) continue;
    const endpoint = base + suffix;
    const cookieName =
      (opts.secure ? "__Secure-" : "") + "hooshix_email_" + kind;
    const cookie = {
      httpOnly: true,
      secure: opts.secure,
      sameSite: "lax" as const,
      path: endpoint,
    };
    const getToken = (req: Request) =>
      req.headers.cookie
        ?.split(";")
        .map((pair) => pair.trim())
        .find((pair) => pair.startsWith(cookieName + "="))
        ?.slice(cookieName.length + 1) ?? "";
    route.get("/console" + suffix, (req, res) => {
      if ("ticket" in req.query) {
        const value =
          typeof req.query.ticket === "string" ? req.query.ticket : "";
        if (!validEmailTicket(value)) {
          page(
            res,
            opts,
            title,
            NoticeView("لینک معتبر نیست. درخواست تازه‌ای بفرست."),
            400,
          );
          return;
        }
        res
          .set({
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          })
          .cookie(cookieName, value, { ...cookie, maxAge: 20 * 60 * 1000 })
          .redirect(303, endpoint);
        return;
      }
      if (!validEmailTicket(getToken(req))) {
        page(res, opts, title, NoticeView("لینک را از ایمیل باز کن."), 400);
        return;
      }
      page(
        res,
        opts,
        title,
        PasswordActionForm({ action: endpoint, verify: kind === "verify" }),
      );
    });
    route.post("/console" + suffix, check, formBody, async (req, res) => {
      const password = textField(req.body?.password);
      if (
        kind !== "verify" &&
        (password.length < 12 || password !== textField(req.body?.confirmation))
      ) {
        page(
          res,
          opts,
          title,
          NoticeView("رمز تازه و تکرار آن باید یکسان و دست‌کم ۱۲ نویسه باشند."),
          400,
        );
        return;
      }
      const ok = await mail.complete(
        kind,
        req.ip ?? "local",
        getToken(req),
        password,
      );
      res.clearCookie(cookieName, cookie);
      if (!ok) {
        page(
          res,
          opts,
          title,
          NoticeView("لینک منقضی یا استفاده شده است. درخواست تازه‌ای بفرست."),
          400,
        );
        return;
      }
      res.redirect(303, kind === "verify" ? base : base + "/login");
    });
  }
  return route;
}
