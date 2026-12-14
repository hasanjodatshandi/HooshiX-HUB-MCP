import test from "node:test";
import assert from "node:assert/strict";
import { sendmailSender } from "../../out/native-auth/infrastructure/local-outbound-mail.js";

test("local sender uses a fixed From and encodes the mail, rejecting abnormal recipient headers", async () => {
  const messages: { body: string; from: string; to: string }[] = [];
  const send = sendmailSender(
    "accounts@hooshix.com",
    async (body, from, to) => {
      messages.push({ body, from, to });
    },
  );
  const expected =
    "https://hub.hooshix.com/oauth/console/verify-email?ticket=synthetic-fixture";
  await send({ to: "signup-qa@hooshix.test", kind: "verify", link: expected });
  assert.equal(messages[0]?.from, "accounts@hooshix.com");
  assert.equal(messages[0]?.to, "signup-qa@hooshix.test");
  assert.match(messages[0]!.body, /From: HooshiX <accounts@hooshix\.com>/);
  const payload = messages[0]!.body.split("\r\n\r\n")[1]!;
  assert.ok(
    Buffer.from(payload.replaceAll("\r\n", ""), "base64")
      .toString("utf8")
      .includes(expected),
  );
  await assert.rejects(() =>
    send({
      to: "a@invalid.test\r\nBcc: other@invalid.test",
      kind: "verify",
      link: expected,
    }),
  );
  assert.equal(messages.length, 1);
});
