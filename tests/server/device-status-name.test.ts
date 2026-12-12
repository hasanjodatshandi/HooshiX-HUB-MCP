import assert from "node:assert/strict";
import test from "node:test";
import { deviceStatusTool } from "../../out/server/tools/device-status.js";

function registeredName() {
  let name = "";
  const server = {
    registerTool(value: string) {
      name = value;
    },
  };
  deviceStatusTool.register(server as never, {
    subject: "fixture",
    services: {},
  });
  return name;
}

test("the status tool always registers device_status, even with a legacy environment", () => {
  const previous = process.env.HOOSHIX_LEGACY_STATUS_NAME;
  try {
    delete process.env.HOOSHIX_LEGACY_STATUS_NAME;
    assert.equal(registeredName(), "device_status");
    process.env.HOOSHIX_LEGACY_STATUS_NAME = "1";
    assert.equal(registeredName(), "device_status");
  } finally {
    if (previous === undefined) delete process.env.HOOSHIX_LEGACY_STATUS_NAME;
    else process.env.HOOSHIX_LEGACY_STATUS_NAME = previous;
  }
});
