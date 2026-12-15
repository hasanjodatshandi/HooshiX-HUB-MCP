import type { Kysely } from "kysely";
import { errors, type Adapter, type AdapterPayload } from "oidc-provider";
import type { IdentityTables } from "./identity-entities.js";
const now = () => Math.floor(Date.now() / 1000);
const stringValue = (x: unknown) => (typeof x === "string" ? x : null);
export function oauthAdapter(
  db: Kysely<IdentityTables>,
  model: string,
  deviceTabXsrf?: (sessionId: string) => string | undefined,
): Adapter {
  const findBy = async (field: "id" | "uid" | "user_code", value: string) => {
    const row = await db
      .selectFrom("oauth")
      .select(["payload", "consumed"])
      .where("model", "=", model)
      .where(field, "=", value)
      .where((q) => q.or([q("expires", "is", null), q("expires", ">", now())]))
      .executeTakeFirst();
    if (!row) return undefined;
    const payload = JSON.parse(row.payload) as AdapterPayload;
    const proof =
      model === "Session" && field === "id"
        ? deviceTabXsrf?.(value)
        : undefined;
    return {
      ...payload,
      // Only a proof tied to this browser cookie can supply a per-request CSRF value.
      ...(proof ? { state: { secret: proof } } : {}),
      ...(row.consumed === null ? {} : { consumed: row.consumed }),
    };
  };
  return {
    upsert: async (id, payload, expiresIn) => {
      const account =
        stringValue(payload.accountId) ??
        stringValue(payload.sub) ??
        stringValue(payload.result?.login?.accountId) ??
        stringValue(payload.lastSubmission?.login?.accountId) ??
        stringValue(payload.session?.accountId);
      const data = {
        payload: JSON.stringify(payload),
        expires: expiresIn === undefined ? null : now() + expiresIn,
        grant_id: stringValue(payload.grantId),
        account_id: account,
        uid: stringValue(payload.uid),
        user_code: stringValue(payload.userCode),
      };
      const insert = db.insertInto("oauth");
      const row =
        account === null
          ? insert.values({ model, id, consumed: null, ...data })
          : insert
              .columns([
                "model",
                "id",
                "consumed",
                "payload",
                "expires",
                "grant_id",
                "account_id",
                "uid",
                "user_code",
              ])
              .expression((q) =>
                q
                  .selectFrom("accounts")
                  .where("id", "=", account)
                  .where("active", "=", 1)
                  .select((eb) => [
                    eb.val(model).as("model"),
                    eb.val(id).as("id"),
                    eb.val(null).as("consumed"),
                    eb.val(data.payload).as("payload"),
                    eb.val(data.expires).as("expires"),
                    eb.val(data.grant_id).as("grant_id"),
                    eb.ref("id").as("account_id"),
                    eb.val(data.uid).as("uid"),
                    eb.val(data.user_code).as("user_code"),
                  ]),
              );
      const saved = await row
        .onConflict((q) => q.columns(["model", "id"]).doUpdateSet(data))
        .executeTakeFirst();
      if (saved.numInsertedOrUpdatedRows !== 1n)
        throw new errors.InvalidGrant("OAuth account is unavailable");
    },
    find: (id) => findBy("id", id),
    findByUid: (id) => findBy("uid", id),
    findByUserCode: (code) => findBy("user_code", code),
    destroy: async (id) => {
      await db
        .deleteFrom("oauth")
        .where("model", "=", model)
        .where("id", "=", id)
        .execute();
    },
    consume: async (id) => {
      const t = now();
      const changed = await db
        .updateTable("oauth")
        .set({ consumed: t })
        .where("model", "=", model)
        .where("id", "=", id)
        .where("consumed", "is", null)
        .where((q) => q.or([q("expires", "is", null), q("expires", ">", t)]))
        .executeTakeFirst();
      if (changed.numUpdatedRows !== 1n)
        throw new errors.InvalidGrant(
          "OAuth grant already consumed or expired",
        );
    },
    revokeByGrantId: async (id) => {
      await db
        .deleteFrom("oauth")
        .where("model", "=", model)
        .where("grant_id", "=", id)
        .execute();
    },
  };
}
