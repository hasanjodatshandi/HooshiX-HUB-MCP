import { normalizeEmail } from "../domain/accounts.js";
import {
  type EmailAction,
  type EmailActionSender,
  validEmail,
} from "../domain/email-actions.js";
import type { NativeAuthStore } from "../infrastructure/sqlite-store.js";

export class EmailAccountService {
  private deliveries = 0;
  constructor(
    private readonly store: NativeAuthStore,
    private readonly sender: EmailActionSender,
    private readonly origin: string,
    private readonly prefix: string,
  ) {}
  async request(
    kind: EmailAction,
    ip: string,
    rawEmail: string,
    name = "",
    id?: string,
  ) {
    const email = normalizeEmail(rawEmail);
    if (!validEmail(email)) return;
    if (
      !(await this.store.limit("email-request-global", "all", 35, 60)) ||
      !(await this.store.limit("email-request-ip", ip, 10, 300)) ||
      !(await this.store.limit("email-request-" + kind, email, 3, 900)) ||
      this.deliveries >= 5
    )
      return;
    this.deliveries++;
    try {
      const token = await this.store.issueEmailAction(
        kind,
        email,
        name.trim(),
        id,
      );
      if (!token) return;
      const path = {
        signup: "/console/complete-registration",
        verify: "/console/verify-email",
        reset: "/console/reset-password",
      }[kind];
      const url = new URL(this.prefix + path, this.origin);
      url.searchParams.set("ticket", token);
      try {
        await this.sender({ to: email, kind, link: url.href });
      } catch {
        // Do not log addresses, provider errors or bearer links.
        console.error("Native account email delivery failed");
      }
    } finally {
      this.deliveries--;
    }
  }
  async complete(kind: EmailAction, ip: string, ticket: string, password = "") {
    if (
      !(await this.store.limit("email-complete-global", "all", 70, 60)) ||
      !(await this.store.limit("email-complete-ip", ip, 18, 60))
    )
      return false;
    return this.store.completeEmailAction(kind, ticket, password);
  }
}
