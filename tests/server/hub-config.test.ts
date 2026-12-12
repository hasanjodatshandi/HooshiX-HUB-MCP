import assert from "node:assert/strict";
import test from "node:test";
import shippedUploadConfig from "../../out/server/attachment-download-config.json" with { type: "json" };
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

test("upload host settings accept exact names or the explicit OpenAI root", () => {
  assert.deepEqual(
    parseHubConfig(defaultHubConfig).uploadDownloadHosts,
    shippedUploadConfig.uploadDownloadHosts,
  );
  assert.deepEqual(
    parseHubConfig({
      ...defaultHubConfig,
      uploadDownloadHosts: ["oaiusercontent.com"],
    }).uploadDownloadHosts,
    ["oaiusercontent.com"],
  );
  assert.deepEqual(
    parseHubConfig({
      ...defaultHubConfig,
      uploadDownloadHosts: ["cdn-test.oaiusercontent.com"],
    }).uploadDownloadHosts,
    ["cdn-test.oaiusercontent.com"],
  );
  assert.deepEqual(
    parseHubConfig({
      ...defaultHubConfig,
      uploadDownloadHosts: [],
    }).uploadDownloadHosts,
    [],
  );
  for (const host of [
    "*.oaiusercontent.com",
    "https://files.oaiusercontent.com",
    "files.oaiusercontent.com:443",
    "127.0.0.1",
    "files.oaiusercontent.com.example.test",
    "files.oaiusercontent.com/path",
    "files.oaiusercontent.com\n",
    "files.oaiusercontent.com.",
    "-files.oaiusercontent.com",
  ])
    assert.throws(() =>
      parseHubConfig({
        ...defaultHubConfig,
        uploadDownloadHosts: [host],
      }),
    );
});
