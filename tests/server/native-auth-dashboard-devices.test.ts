import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openDeviceStore } from "../../out/server/device-store.js";
import { readOwnedDashboardDevices } from "../../out/native-auth/infrastructure/dashboard-devices.js";
import { DashboardDevices } from "../../out/native-auth/presentation/dashboard-devices.js";

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";

test("dashboard reads a fresh private snapshot and returns only names owned by the session", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hooshix-dashboard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "devices.json");
  const hub = openDeviceStore(path, [owner, other], { initialize: true });
  hub.set(owner, "a".repeat(64), "Quantum");
  hub.set(owner, "b".repeat(64));
  hub.set(other, "c".repeat(64), "Private other device");
  const before = readFileSync(path);
  const own = readOwnedDashboardDevices(path, { id: owner });
  assert.deepEqual(own, [{ name: "Quantum" }, { name: null }]);
  assert.deepEqual(readOwnedDashboardDevices(path, { id: other }), [
    { name: "Private other device" },
  ]);
  assert.deepEqual(readFileSync(path), before);
  const html = renderToStaticMarkup(
    createElement(DashboardDevices, { devices: own }),
  );
  assert.match(html, /Quantum/);
  assert.match(html, /دستگاه بدون نام/);
  assert.doesNotMatch(html, /Private other device|aaaaaaaaaaaa/);
  const escaped = renderToStaticMarkup(
    createElement(DashboardDevices, { devices: [{ name: "<script>" }] }),
  );
  assert.match(escaped, /&lt;script&gt;/);
  assert.doesNotMatch(escaped, /<script>/);
  hub.set(owner, null, undefined, ["a".repeat(64)]);
  assert.deepEqual(readOwnedDashboardDevices(path, { id: owner }), [
    { name: null },
  ]);
  assert.deepEqual(readOwnedDashboardDevices(undefined, { id: owner }), []);
  assert.throws(() => readOwnedDashboardDevices(path, { id: "invalid" }));
  const alias = join(dir, "alias.json");
  symlinkSync(path, alias);
  assert.throws(() => readOwnedDashboardDevices(alias, { id: owner }));
  chmodSync(path, 0o644);
  assert.throws(() => readOwnedDashboardDevices(path, { id: owner }));
});
