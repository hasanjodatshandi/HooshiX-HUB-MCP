import assert from "node:assert/strict";
import test from "node:test";
import { uploadDeviceJobResult } from "../../out/extension/application/job-polling.cjs";
import { DeviceRequestError } from "../../out/extension/device-client.cjs";

test("a transient result upload error retries only the same receipt", async () => {
  const signal = new AbortController().signal;
  let uploads = 0;
  const result = await uploadDeviceJobResult(
    async () => {
      if (++uploads === 1) throw new TypeError("transient connection loss");
    },
    signal,
    () => true,
  );
  assert.equal(result, "sent");
  assert.equal(uploads, 2);
});

test("a rejected result or disconnected editor never retries its upload", async () => {
  const abort = new AbortController();
  let uploads = 0;
  const result = await uploadDeviceJobResult(
    async () => {
      uploads++;
      throw new DeviceRequestError(401, 0);
    },
    abort.signal,
    () => true,
  );
  assert.equal(result, "unconfirmed");
  abort.abort();
  assert.equal(
    await uploadDeviceJobResult(
      async () => {
        uploads++;
      },
      abort.signal,
      () => false,
    ),
    "not_sent",
  );
  assert.equal(uploads, 1);
});
