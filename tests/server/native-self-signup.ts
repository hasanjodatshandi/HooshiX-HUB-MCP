import assert from "node:assert/strict";
import type { EmailActionMessage } from "../../out/native-auth/domain/email-actions.js";
import type { NativeAuthStore } from "../../out/native-auth/infrastructure/sqlite-store.js";

export async function selfSignupFixture(
  store: NativeAuthStore,
  call: (path: string, form?: Record<string, string>) => Promise<Response>,
  prefix: string,
  messages: EmailActionMessage[],
  email: string,
  password: string,
) {
  const console = prefix + "/console";
  assert.equal(
    (await call(console + "/register", { email, name: "Self-signup fixture" }))
      .status,
    200,
  );
  for (let i = 0; i < 80 && !messages.length; i++)
    await new Promise((ok) => setTimeout(ok, 10));
  const signup = messages.find((m) => m.to === email && m.kind === "signup");
  assert.ok(signup);
  assert.equal((await call(signup.link)).status, 303);
  assert.equal(
    (
      await call(console + "/complete-registration", {
        password,
        confirmation: password,
      })
    ).status,
    303,
  );
  const account = (await store.listAccounts()).find((a) => a.email === email);
  assert.ok(account?.active);
  assert.equal(account.admin, false);
  assert.equal(await store.emailVerified(account.id), true);
  assert.deepEqual(account.permissions, ["mcp:status:read", "device:pair"]);
  return account;
}
