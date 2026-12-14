import type { Configuration, KoaContextWithOIDC } from "oidc-provider";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceTabProof } from "../oauth/device-tab-proof.js";
import type { IdentityConfig } from "../config.js";
import { Layout, NoticeView } from "./panel-views.js";

export type DeviceViews = Pick<
  NonNullable<NonNullable<Configuration["features"]>["deviceFlow"]>,
  "userCodeInputSource" | "userCodeConfirmSource" | "successSource"
>;
function render(
  cfg: IdentityConfig,
  ctx: KoaContextWithOIDC,
  title: string,
  children: ReactNode,
) {
  ctx.set("Cache-Control", "no-store");
  ctx.set("Referrer-Policy", "same-origin");
  ctx.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  ctx.type = "html";
  ctx.body =
    "<!doctype html>" +
    renderToStaticMarkup(
      Layout({ title, stylesheet: cfg.prefix + "/console.css", children }),
    );
}

export function deviceViews(cfg: IdentityConfig): DeviceViews {
  // The OAuth library renders this form, including its validated action and anti-CSRF fields.
  // Never pass user or device HTML through this boundary.
  const providerForm = (form: string) => (
    <div dangerouslySetInnerHTML={{ __html: form }} />
  );
  return {
    userCodeInputSource: (ctx, form, _out, error) => {
      const problem = error as
        | { name?: string; message?: string; error_description?: string }
        | undefined;
      const explanation = problem?.error_description ?? problem?.message ?? "";
      const issue = !problem
        ? undefined
        : /xsrf|device form details/i.test(explanation)
          ? "browser-session"
          : problem.name === "NoCodeError"
            ? "missing-code"
            : problem.name === "ExpiredError"
              ? "expired-code"
              : problem.name === "AlreadyUsedError"
                ? "already-used"
                : problem.name === "NotFoundError"
                  ? "unknown-code"
                  : problem.name === "AbortedError"
                    ? "cancelled"
                    : "other";
      // Record only the failure category, never the code, cookie, or request body.
      if (issue && issue !== "cancelled")
        console.warn("device-verification:", issue);
      const message =
        issue === "browser-session"
          ? "نشست این صفحه معتبر نیست. تب‌های قبلی اتصال را ببند و لینک تازه را باز کن."
          : issue === "already-used"
            ? "این درخواست قبلاً تأیید شده است. وضعیت را در VS Code ببین."
            : issue === "cancelled"
              ? "اتصال لغو شد."
              : "این درخواست معتبر نیست. اتصال تازه‌ای از VS Code شروع کن.";
      return render(
        cfg,
        ctx,
        "ورود کد دستگاه",
        <section className="narrow oauth-form">
          {issue && <p role="alert">{message}</p>}
          <p>کدی را که VS Code نمایش می‌دهد وارد کن.</p>
          {providerForm(form)}
          <button type="submit" form="op.deviceInputForm">
            ادامه
          </button>
        </section>,
      );
    },
    userCodeConfirmSource: (ctx, form, _client, _device, userCode) =>
      render(
        cfg,
        ctx,
        "تأیید اتصال دستگاه",
        <section className="narrow oauth-form">
          <p>فقط اگر این کد با کد VS Code یکی است، اتصال را تأیید کن.</p>
          <p>
            <code dir="ltr">{userCode}</code>
          </p>
          {providerForm(form)}
          <div className="bar">
            <button type="submit" form="op.deviceConfirmForm">
              تأیید اتصال
            </button>
            <button
              type="submit"
              form="op.deviceConfirmForm"
              name="abort"
              value="yes"
              className="secondary"
            >
              لغو
            </button>
          </div>
        </section>,
      ),
    successSource: (ctx) =>
      render(
        cfg,
        ctx,
        "دستگاه وصل شد",
        NoticeView("می‌توانی این پنجره را ببندی و برگردی به VS Code."),
      ),
  };
}

// Keep the provider's session and CSRF checks, but skip its automatic form POST.
// A browser opening a complete link should only POST after the user confirms.
export function completeDeviceLink(
  cfg: IdentityConfig,
  deviceProof: DeviceTabProof,
) {
  return async (ctx: KoaContextWithOIDC, next: () => Promise<unknown>) => {
    await next();
    if (
      ctx.method !== "GET" ||
      ctx.status !== 200 ||
      ctx.oidc?.route !== "code_verification"
    )
      return;
    const userCode = ctx.oidc.params?.user_code;
    const sessionId = ctx.oidc.session?.jti;
    const secret = ctx.oidc.session?.state?.secret;
    if (
      typeof userCode !== "string" ||
      !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode) ||
      typeof secret !== "string" ||
      typeof sessionId !== "string"
    )
      return;
    render(
      cfg,
      ctx,
      "تأیید اتصال دستگاه",
      <section className="narrow oauth-form">
        <p>کد درخواست VS Code:</p>
        <p>
          <code dir="ltr">{userCode}</code>
        </p>
        <p>اگر این درخواست را خودت آغاز کردی و کد یکی است، تأیید کن.</p>
        <form
          method="post"
          action={cfg.prefix + "/device"}
          id="op.deviceConfirmForm"
        >
          <input type="hidden" name="xsrf" value={secret} />
          <input type="hidden" name="user_code" value={userCode} />
          <input
            type="hidden"
            name="device_tab"
            value={deviceProof.issue(sessionId, userCode)}
          />
          <div className="bar">
            <button
              type="submit"
              form="op.deviceConfirmForm"
              name="confirm"
              value="yes"
            >
              تأیید اتصال
            </button>
            <button
              type="submit"
              name="abort"
              value="yes"
              className="secondary"
            >
              لغو
            </button>
          </div>
        </form>
      </section>,
    );
  };
}
