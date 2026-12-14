import type { Account } from "../domain/accounts.js";
export interface AccountDirectory {
  account(id: string): Promise<Account | undefined>;
  authenticate(email: string, password: string): Promise<Account | undefined>;
  limit(
    kind: string,
    key: string,
    maximum: number,
    windowSeconds: number,
  ): Promise<boolean>;
  addAccount(
    email: string,
    name: string,
    password: string,
    bootstrap?: boolean,
  ): Promise<Account>;
}
export class AccountService {
  constructor(private readonly directory: AccountDirectory) {}
  account(id: string) {
    return this.directory.account(id);
  }
  async login(ip: string, email: string, password: string) {
    if (
      !(await this.directory.limit("login-global", "all", 90, 60)) ||
      !(await this.directory.limit("login-address", ip, 18, 60)) ||
      !(await this.directory.limit(
        "login-account",
        email.trim().toLowerCase(),
        8,
        300,
      ))
    )
      return undefined;
    return this.directory.authenticate(email, password);
  }
  async register(ip: string, email: string, name: string, password: string) {
    if (
      !(await this.directory.limit("registrations-global", "all", 30, 60)) ||
      !(await this.directory.limit("registrations-address", ip, 5, 300))
    )
      return "rate_limited" as const;
    try {
      await this.directory.addAccount(email, name, password);
    } catch {
      return "invalid" as const;
    }
    return "created" as const;
  }
}
