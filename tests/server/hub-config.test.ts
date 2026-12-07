import assert from "node:assert/strict";
import test from "node:test";
import {
  parseHubConfig,
  defaultHubConfig,
} from "../../out/server/hub-config.js";

test("تنظیم جداگانه نشانی ورود و پورت‌های هاب جدید را مشخص می‌کند", () => {
  const current = parseHubConfig(defaultHubConfig);
  const next = parseHubConfig({
    origin: "https://hub.example.invalid",
    realm: "hub",
    deviceClientId: "hub-device",
    browserApprovalClientId: "hub-browser-approval",
    devicePort: 45994,
    mcpPort: 45995,
    relayPort: 45997,
  });
  assert.equal(current.devicePort, 45894);
  assert.equal(next.issuer, "https://hub.example.invalid/realms/hub");
  assert.equal(next.resource, "https://hub.example.invalid/mcp");
  assert.equal(next.relayPort, 45997);
});
test("نشانی ورود غیر HTTPS و پورت تکراری پذیرفته نمی‌شوند", () => {
  for (const edits of [
    { origin: "http://hub.example.invalid" },
    { origin: "https://someone@hub.example.invalid" },
    { origin: "https://hub.example.invalid/unexpected" },
    { realm: "hidden/realm" },
    { relayPort: defaultHubConfig.mcpPort },
  ])
    assert.throws(() => parseHubConfig({ ...defaultHubConfig, ...edits }));
});
