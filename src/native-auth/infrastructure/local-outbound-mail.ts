import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import type { EmailActionSender } from "../domain/email-actions.js";
import { resendSender } from "./email-sender.js";

type LocalSubmit = (message: string, from: string, to: string) => Promise<void>;
const sendmail = "/usr/sbin/sendmail";
const mailbox = (value: string) =>
  value.length <= 254 &&
  /^[A-Za-z0-9][A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]*@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(
    value,
  );

const localSubmit: LocalSubmit = (message, from, to) =>
  new Promise((ok, reject) => {
    const child = execFile(
      sendmail,
      ["-i", "-f", from, "--", to],
      {
        timeout: 8000,
        maxBuffer: 32768,
      },
      (error) => {
        if (error)
          reject(new Error("Local email queue did not accept the message"));
        else ok();
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(message);
  });

export function sendmailSender(
  from: string,
  submit: LocalSubmit = localSubmit,
): EmailActionSender {
  if (!mailbox(from)) throw new Error("Provide a bare sender email address");
  if (submit === localSubmit) accessSync(sendmail, constants.X_OK);
  return async ({ to, kind, link }) => {
    if (!mailbox(to)) throw new Error("Invalid recipient email address");
    const subject =
      kind === "reset" ? "بازیابی رمز عبور هوشیکس" : "تأیید ایمیل حساب هوشیکس";
    const text =
      subject +
      "\n\n" +
      link +
      "\n\nاگر این درخواست از طرف تو نبوده، ایمیل را نادیده بگیر.";
    const body =
      Buffer.from(text)
        .toString("base64")
        .match(/.{1,76}/g)
        ?.join("\r\n") ?? "";
    await submit(
      [
        "From: HooshiX <" + from + ">",
        "To: " + to,
        "Subject: =?UTF-8?B?" + Buffer.from(subject).toString("base64") + "?=",
        "Date: " + new Date().toUTCString(),
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: base64",
        "",
        body,
        "",
      ].join("\r\n"),
      from,
      to,
    );
  };
}

export function configuredOutboundSender(
  env: NodeJS.ProcessEnv,
): EmailActionSender | undefined {
  const transport = env.HOOSHIX_NATIVE_EMAIL_TRANSPORT?.trim();
  if (transport === "sendmail") {
    return sendmailSender(env.HOOSHIX_NATIVE_EMAIL_FROM?.trim() ?? "");
  }
  if (transport === undefined || transport === "" || transport === "resend")
    return resendSender(env);
  throw new Error("Unsupported native email transport");
}
