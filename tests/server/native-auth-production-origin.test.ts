import test from "node:test";
import assert from "node:assert/strict";
import { readIdentityConfig } from "../../out/native-auth/config.js";
import { EmailAccountService } from "../../out/native-auth/application/email-account-service.js";
import type { NativeAuthStore } from "../../out/native-auth/infrastructure/sqlite-store.js";
import type { EmailActionMessage } from "../../out/native-auth/domain/email-actions.js";
const production = {
  HOOSHIX_NATIVE_AUTH_MODE: "production",
  HOOSHIX_NATIVE_AUTH_ORIGIN: "https://hub.hooshix.com",
  HOOSHIX_NATIVE_AUTH_STATE_DIR: "/var/lib/hooshix-native/identity",
};
test("production requires an explicit public HTTPS origin; local developer preview remains available", () => {
  const valid = readIdentityConfig(production);
  assert.equal(valid.issuer, "https://hub.hooshix.com/oauth");
  for (const unsafe of [
    undefined,
    "http://127.0.0.1:48061",
    "https://localhost",
    "https://127.0.0.1",
    "https://192.168.1.62",
    "https://hooshix.test",
  ]) {
    assert.throws(
      () =>
        readIdentityConfig({
          ...production,
          ...{ HOOSHIX_NATIVE_AUTH_ORIGIN: unsafe },
        }),
      /production requires/,
    );
  }
  assert.throws(
    () =>
      readIdentityConfig({
        ...production,
        NODE_ENV: "production",
        HOOSHIX_NATIVE_AUTH_MODE: "development",
      }),
    /Explicit production identity mode/,
  );
  assert.equal(readIdentityConfig({}).origin, "http://127.0.0.1:46931");
});
test("signup, email verification, and password reset use the configured production site", async () => {
  const cfg = readIdentityConfig(production);
  const collected: EmailActionMessage[] = [];
  const stub = {
    limit: async () => true,
    issueEmailAction: async () => "synthetic-ticket",
  } as unknown as NativeAuthStore;
  const service = new EmailAccountService(
    stub,
    async (message) => {
      collected.push(message);
    },
    cfg.origin,
    cfg.prefix,
  );
  for (const action of ["signup", "verify", "reset"] as const) {
    await service.request(
      action,
      "127.0.0.1",
      "fixture@hooshix.invalid",
      "Fixture",
      "test-id",
    );
  }
  assert.deepEqual(
    collected.map(({ link }) => link),
    [
      "https://hub.hooshix.com/oauth/console/complete-registration?ticket=synthetic-ticket",
      "https://hub.hooshix.com/oauth/console/verify-email?ticket=synthetic-ticket",
      "https://hub.hooshix.com/oauth/console/reset-password?ticket=synthetic-ticket",
    ],
  );
});
