import test from "node:test";
import assert from "node:assert/strict";
import { toolPolicy } from "../../out/server/tool-policy.js";

test("سیاست مرکزی گروه دسترسی ناشناخته و درخواست بدون هویت را رد می‌کند", () => {
  assert.equal(toolPolicy("authenticated", { subject: "user" }).kind, "allow");
  assert.equal(toolPolicy("authenticated", { subject: "" }).kind, "deny");
  assert.equal(toolPolicy("unknown", { subject: "user" }).kind, "deny");
  assert.equal(toolPolicy("toString", { subject: "user" }).kind, "deny");
});
