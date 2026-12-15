import { randomBytes, randomUUID, createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { isAccountId } from "../../server/account-access.js";
import {
  ACCOUNT_SCOPES,
  DEVICE_PAIR,
  accountInput,
  defaultPermissions,
  normalizeEmail,
  normalizedPermissions,
  type Account,
} from "../domain/accounts.js";
import { type EmailAction, validEmailTicket } from "../domain/email-actions.js";
import { PasswordHasher } from "./passwords.js";
import { openIdentityDatabase } from "./identity-database.js";
import type {
  IdentityAccountRow,
  IdentityTables,
} from "./identity-entities.js";
const now = () => Math.floor(Date.now() / 1000);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const PANEL_TTL = 8 * 3600;
const attemptKey = (kind: string, key: string) => kind + ":" + digest(key);
const normalize = (r: IdentityAccountRow): Account => ({
  id: r.id,
  email: r.email,
  name: r.name,
  admin: r.admin === 1,
  active: r.active === 1,
  permissions: JSON.parse(r.permissions) as string[],
});
type IdentityDatabase = Awaited<ReturnType<typeof openIdentityDatabase>>;
export class NativeAuthStore {
  private readonly passwords = new PasswordHasher();
  private constructor(private readonly database: IdentityDatabase) {}
  static async open(dir: string) {
    return new NativeAuthStore(await openIdentityDatabase(dir));
  }
  get db() {
    return this.database.db;
  }
  close() {
    return this.database.close();
  }
  async gc() {
    const time = now();
    await this.database.transaction(async (db) => {
      await db.deleteFrom("oauth").where("expires", "<=", time).execute();
      await db
        .deleteFrom("email_actions")
        .where("expires", "<=", time)
        .execute();
      await db
        .deleteFrom("panel_sessions")
        .where("expires", "<=", time)
        .execute();
      await db.deleteFrom("attempts").where("expires", "<=", time).execute();
      await db
        .deleteFrom("audit")
        .where("at", "<=", time - 90 * 86400)
        .execute();
    });
  }
  async account(id: string) {
    const row = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row && normalize(row);
  }
  async listAccounts() {
    return (
      await this.db
        .selectFrom("accounts")
        .selectAll()
        .orderBy("email")
        .limit(250)
        .execute()
    ).map(normalize);
  }
  limit(kind: string, key: string, maximum: number, windowSeconds: number) {
    const id = attemptKey(kind, key),
      time = now();
    return this.database.transaction(async (db) => {
      const existing = await db
        .selectFrom("attempts")
        .select(["count", "expires"])
        .where("key", "=", id)
        .executeTakeFirst();
      const existingValid = !!existing && existing.expires > time;
      const count = existingValid ? existing.count + 1 : 1;
      const expires = existingValid ? existing.expires : time + windowSeconds;
      await db
        .insertInto("attempts")
        .values({ key: id, count, expires })
        .onConflict((q) => q.column("key").doUpdateSet({ count, expires }))
        .execute();
      return count <= maximum;
    });
  }
  async addAccount(
    email: string,
    name: string,
    password: string,
    bootstrap = false,
  ) {
    ({ email, name, password } = accountInput(email, name, password));
    const { salt, hash } = await this.passwords.encode(password);
    const row: IdentityAccountRow = {
      id: randomUUID(),
      email,
      name,
      admin: Number(bootstrap),
      active: 1,
      permissions: JSON.stringify(
        bootstrap ? ACCOUNT_SCOPES : defaultPermissions,
      ),
      salt,
      hash,
    };
    await this.database.transaction(async (db) => {
      if (
        bootstrap &&
        (await db
          .selectFrom("accounts")
          .select("id")
          .limit(1)
          .executeTakeFirst())
      )
        throw new Error("Bootstrap is only for the first account");
      await db.insertInto("accounts").values(row).execute();
    });
    return normalize(row);
  }
  async emailVerified(id: string) {
    return !!(await this.db
      .selectFrom("verified_emails")
      .select("account_id")
      .where("account_id", "=", id)
      .executeTakeFirst());
  }
  async issueEmailAction(
    kind: EmailAction,
    email: string,
    name: string,
    id?: string,
  ) {
    const time = now();
    const token = randomBytes(32).toString("base64url");
    return this.database.transaction(async (db) => {
      const current = await db
        .selectFrom("accounts")
        .select(["id", "active"])
        .where("email", "=", email)
        .executeTakeFirst();
      const verified =
        current &&
        (await db
          .selectFrom("verified_emails")
          .select("account_id")
          .where("account_id", "=", current.id)
          .executeTakeFirst());
      if (kind === "signup") {
        if (current || name.length < 1 || name.length > 100) return undefined;
      } else {
        if (current?.active !== 1) return undefined;
        if (kind === "verify" && (!id || id !== current.id || verified))
          return undefined;
        if (kind === "reset" && !verified) return undefined;
      }
      await db
        .insertInto("email_actions")
        .values({
          hash: digest(token),
          kind,
          email,
          name: kind === "signup" ? name : "",
          account_id: current?.id ?? null,
          expires: time + (kind === "reset" ? 30 * 60 : 60 * 60),
        })
        .execute();
      return token;
    });
  }
  async completeEmailAction(
    kind: EmailAction,
    token: string,
    password: string,
  ) {
    if (!validEmailTicket(token)) return false;
    const hash = digest(token);
    const ticket = await this.db
      .selectFrom("email_actions")
      .selectAll()
      .where("hash", "=", hash)
      .where("kind", "=", kind)
      .where("expires", ">", now())
      .executeTakeFirst();
    if (!ticket) return false;
    let encoded: { salt: string; hash: string } | undefined;
    if (kind !== "verify") {
      try {
        accountInput(ticket.email, ticket.name || "Account", password);
      } catch {
        return false;
      }
      encoded = await this.passwords.encode(password);
    }
    return this.database.transaction(async (db) => {
      const used = await db
        .deleteFrom("email_actions")
        .where("hash", "=", hash)
        .where("kind", "=", kind)
        .where("expires", ">", now())
        .returningAll()
        .executeTakeFirst();
      if (!used) return false;
      const current = await db
        .selectFrom("accounts")
        .select(["id", "active"])
        .where("email", "=", used.email)
        .executeTakeFirst();
      if (kind === "signup") {
        if (current || !encoded || used.account_id) return false;
        const id = randomUUID();
        await db
          .insertInto("accounts")
          .values({
            id,
            email: used.email,
            name: used.name,
            ...encoded,
            active: 1,
            admin: 0,
            permissions: JSON.stringify([...defaultPermissions, DEVICE_PAIR]),
          })
          .execute();
        await db
          .insertInto("verified_emails")
          .values({ account_id: id, verified_at: now() })
          .execute();
        await db
          .deleteFrom("email_actions")
          .where("email", "=", used.email)
          .where("kind", "=", kind)
          .execute();
        return true;
      }
      if (!current || current.active !== 1 || current.id !== used.account_id)
        return false;
      if (kind === "verify") {
        await db
          .insertInto("verified_emails")
          .values({
            account_id: current.id,
            verified_at: now(),
          })
          .onConflict((conflict) => conflict.column("account_id").doNothing())
          .execute();
      } else {
        const verified = await db
          .selectFrom("verified_emails")
          .select("account_id")
          .where("account_id", "=", current.id)
          .executeTakeFirst();
        if (!verified || !encoded) return false;
        await db
          .updateTable("accounts")
          .set(encoded)
          .where("id", "=", current.id)
          .execute();
        await this.revoke(db, current.id);
      }
      await db
        .deleteFrom("email_actions")
        .where("email", "=", used.email)
        .where("kind", "=", kind)
        .execute();
      return true;
    });
  }
  async changeOwnPassword(id: string, previous: string, password: string) {
    const row = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "=", id)
      .where("active", "=", 1)
      .executeTakeFirst();
    if (!row || Buffer.byteLength(previous) > 256 || previous === password)
      return false;
    try {
      accountInput(row.email, row.name, password);
    } catch {
      return false;
    }
    if (!(await this.passwords.verify(previous, row))) return false;
    const encoded = await this.passwords.encode(password);
    return this.database.transaction(async (db) => {
      const updated = await db
        .updateTable("accounts")
        .set(encoded)
        .where("id", "=", id)
        .where("active", "=", 1)
        .where("hash", "=", row.hash)
        .executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) return false;
      await db
        .deleteFrom("email_actions")
        .where("account_id", "=", id)
        .where("kind", "=", "reset")
        .execute();
      await this.revoke(db, id);
      return true;
    });
  }
  async authenticate(email: string, password: string) {
    email = normalizeEmail(email);
    if (email.length > 254 || Buffer.byteLength(password) > 256)
      return undefined;
    const row = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("email", "=", email)
      .executeTakeFirst();
    const valid = await this.passwords.verify(password, row);
    return valid && row?.active === 1 ? normalize(row) : undefined;
  }
  async session(accountId: string) {
    const token = randomBytes(32).toString("base64url");
    const inserted = await this.db
      .insertInto("panel_sessions")
      .columns(["hash", "account_id", "expires"])
      .expression((q) =>
        q
          .selectFrom("accounts")
          .where("id", "=", accountId)
          .where("active", "=", 1)
          .select((eb) => [
            eb.val(digest(token)).as("hash"),
            eb.ref("id").as("account_id"),
            eb.val(now() + PANEL_TTL).as("expires"),
          ]),
      )
      .executeTakeFirst();
    if (inserted.numInsertedOrUpdatedRows !== 1n) return undefined;
    return { token, maxAge: PANEL_TTL * 1000 };
  }
  async sessionAccount(token?: string) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const row = await this.db
      .selectFrom("panel_sessions")
      .innerJoin("accounts", "accounts.id", "panel_sessions.account_id")
      .selectAll("accounts")
      .where("panel_sessions.hash", "=", digest(token))
      .where("panel_sessions.expires", ">", now())
      .where("accounts.active", "=", 1)
      .executeTakeFirst();
    return row && normalize(row);
  }
  async closeSession(token?: string) {
    if (token)
      await this.db
        .deleteFrom("panel_sessions")
        .where("hash", "=", digest(token))
        .execute();
  }
  async closeBrowserSessions(id: string) {
    await this.db
      .deleteFrom("oauth")
      .where("model", "=", "Session")
      .where("account_id", "=", id)
      .execute();
  }
  async sessionGeneration(id: string) {
    const row = await this.db
      .selectFrom("account_session_generations")
      .select("generation")
      .where("account_id", "=", id)
      .executeTakeFirst();
    return row?.generation ?? 0;
  }
  async oauthGrantGeneration(account: string, grantId: string) {
    const row = await this.db
      .selectFrom("oauth")
      .leftJoin(
        "account_session_generations",
        "oauth.account_id",
        "account_session_generations.account_id",
      )
      .select("account_session_generations.generation")
      .where("oauth.model", "=", "Grant")
      .where("oauth.id", "=", grantId)
      .where("oauth.account_id", "=", account)
      .where("oauth.expires", ">", now())
      .executeTakeFirst();
    return row ? (row.generation ?? 0) : undefined;
  }
  private async revoke(db: Kysely<IdentityTables>, id: string) {
    await db
      .insertInto("account_session_generations")
      .values({ account_id: id, generation: 1 })
      .onConflict((conflict) =>
        conflict.column("account_id").doUpdateSet((q) => ({
          generation: q("account_session_generations.generation", "+", 1),
        })),
      )
      .execute();
    await this.removeSessions(db, id);
  }
  private async removeSessions(db: Kysely<IdentityTables>, id: string) {
    const grantIds = db
      .selectFrom("oauth")
      .select("id")
      .where("model", "=", "Grant")
      .where("account_id", "=", id);
    await db.deleteFrom("oauth").where("grant_id", "in", grantIds).execute();
    await db.deleteFrom("oauth").where("account_id", "=", id).execute();
    await db
      .deleteFrom("panel_sessions")
      .where("account_id", "=", id)
      .execute();
  }
  revokeAccount(id: string) {
    return this.database.transaction(async (db) => {
      if (
        await db
          .selectFrom("accounts")
          .select("id")
          .where("id", "=", id)
          .executeTakeFirst()
      )
        await this.revoke(db, id);
    });
  }
  async pendingDeletions() {
    const rows = await this.db
      .selectFrom("account_deletions")
      .select("account_id")
      .orderBy("account_id")
      .execute();
    return rows.map(({ account_id }) => account_id);
  }
  async finishDeletion(id: string) {
    await this.db
      .deleteFrom("account_deletions")
      .where("account_id", "=", id)
      .execute();
  }
  deleteAccount(admin: Account, id: string, confirmation: string) {
    if (!isAccountId(id)) return Promise.resolve("not_found" as const);
    return this.database.transaction(async (db) => {
      const actor = await db
        .selectFrom("accounts")
        .select(["admin", "active"])
        .where("id", "=", admin.id)
        .executeTakeFirst();
      if (actor?.admin !== 1 || actor.active !== 1) return "forbidden" as const;
      const account = await db
        .selectFrom("accounts")
        .select("email")
        .where("id", "=", id)
        .where("admin", "=", 0)
        .executeTakeFirst();
      if (!account) return "not_found" as const;
      if (normalizeEmail(confirmation) !== account.email)
        return "confirmation" as const;
      await this.removeSessions(db, id);
      // Older OIDC interactions may only identify the account in their payload.
      await db
        .deleteFrom("oauth")
        .where("model", "=", "Interaction")
        .where((q) =>
          q.or(
            [
              "session.accountId",
              "result.login.accountId",
              "lastSubmission.login.accountId",
            ].map((field) =>
              q(
                q.fn<string>("json_extract", ["payload", q.val("$." + field)]),
                "=",
                id,
              ),
            ),
          ),
        )
        .execute();
      await db
        .deleteFrom("account_session_generations")
        .where("account_id", "=", id)
        .execute();
      await db
        .deleteFrom("verified_emails")
        .where("account_id", "=", id)
        .execute();
      await db
        .deleteFrom("email_actions")
        .where((q) =>
          q.or([q("account_id", "=", id), q("email", "=", account.email)]),
        )
        .execute();
      await db
        .deleteFrom("attempts")
        .where("key", "in", [
          attemptKey("login-account", account.email),
          attemptKey("email-request-signup", account.email),
          attemptKey("email-request-verify", account.email),
          attemptKey("email-request-reset", account.email),
          attemptKey("self-password", id),
        ])
        .execute();
      await db
        .deleteFrom("audit")
        .where((q) => q.or([q("actor", "=", id), q("target", "=", id)]))
        .execute();
      await db.deleteFrom("accounts").where("id", "=", id).execute();
      await db
        .insertInto("account_deletions")
        .values({ account_id: id })
        .execute();
      return "queued" as const;
    });
  }
  changePermissions(
    admin: Account,
    id: string,
    permissions: string[],
    active: boolean,
  ) {
    const scopes = normalizedPermissions(permissions);
    return this.database.transaction(async (db) => {
      const actor = await db
        .selectFrom("accounts")
        .select(["admin", "active"])
        .where("id", "=", admin.id)
        .executeTakeFirst();
      if (actor?.admin !== 1 || actor.active !== 1)
        throw new Error("Forbidden");
      const changed = await db
        .updateTable("accounts")
        .set({ permissions: JSON.stringify(scopes), active: Number(active) })
        .where("id", "=", id)
        .where("admin", "=", 0)
        .executeTakeFirst();
      if (changed.numUpdatedRows !== 1n)
        throw new Error("Invalid account update");
      await this.revoke(db, id);
      await db
        .insertInto("audit")
        .values({
          at: now(),
          actor: admin.id,
          action: "account_permissions_changed",
          target: id,
        })
        .execute();
    });
  }
}
