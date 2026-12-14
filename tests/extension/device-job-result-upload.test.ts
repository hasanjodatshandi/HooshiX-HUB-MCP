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

test("a longer outage and a lost ACK reuse the completed result, including when rate limited", async () => {
  const receipt = { id: "same-receipt", applied: true };
  const uploads: (typeof receipt)[] = [];
  const result = await uploadDeviceJobResult(
    async () => {
      uploads.push(receipt);
      if (uploads.length <= 2) throw new TypeError("network interruption");
      if (uploads.length === 3) throw new DeviceRequestError(429, 1);
      if (uploads.length === 4) throw new DeviceRequestError(503, 0);
    },
    new AbortController().signal,
    () => true,
    { budgetMs: 2000, delays: [1] },
  );
  assert.equal(result, "sent");
  assert.equal(uploads.length, 5);
  assert.ok(uploads.every((value) => value === receipt));
});

test("losing the device association stops retries even after a transport error", async () => {
  let current = true;
  let uploads = 0;
  const result = await uploadDeviceJobResult(
    async () => {
      uploads++;
      current = false;
      throw new TypeError("transport error");
    },
    new AbortController().signal,
    () => current,
    { budgetMs: 2000, delays: [1] },
  );
  assert.equal(result, "unconfirmed");
  assert.equal(uploads, 1);
});
