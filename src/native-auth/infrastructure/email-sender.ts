import type { EmailActionSender } from "../domain/email-actions.js";
import { validEmail } from "../domain/email-actions.js";

export function resendSender(
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch = fetch,
): EmailActionSender | undefined {
  const apiKey = env.HOOSHIX_NATIVE_EMAIL_RESEND_API_KEY?.trim();
  const from = env.HOOSHIX_NATIVE_EMAIL_FROM?.trim();
  if (!apiKey && !from) return undefined;
  if (!apiKey || !from || !validEmail(from))
    throw new Error(
      "Set both the native mail sender address and its Resend credential",
    );
  return async ({ to, kind, link }) => {
    const subject =
      kind === "reset" ? "بازیابی رمز عبور هوشیکس" : "تأیید ایمیل حساب هوشیکس";
    const text =
      subject +
      "\n\n" +
      link +
      "\n\nاگر این درخواست از طرف تو نبوده، ایمیل را نادیده بگیر.";
    const response = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
    });
    const ok = response.ok;
    await response.body?.cancel().catch(() => undefined);
    if (!ok) throw new Error("Native email delivery was not accepted");
  };
}
