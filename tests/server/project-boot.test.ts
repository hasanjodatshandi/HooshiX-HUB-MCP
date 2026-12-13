import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

test(
  "the normal hub launcher opens project storage and advertises both project scopes",
  { timeout: 10_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "hooshix-project-boot-"));
    const origin = "https://hub.example.invalid";
    const issuer = origin + "/realms/hooshix-hub";
    const resource = origin + "/mcp";
    const scopes = [
      "mcp:status:read",
      "mcp:terminal:shell",
      "mcp:projects:read",
      "mcp:projects:write",
    ];
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "fixture" };
    const relay = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          req.url?.endsWith("/certs")
            ? { keys: [jwk] }
            : {
                issuer,
                code_challenge_methods_supported: ["S256"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                scopes_supported: [
                  "openid",
                  "offline_access",
                  "email",
                  ...scopes,
                ],
              },
        ),
      );
    });
    const heldDevice = createServer();
    const heldMcp = createServer();
    const port = async (server: ReturnType<typeof createServer>) => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return (server.address() as AddressInfo).port;
    };
    const close = async (server: ReturnType<typeof createServer>) => {
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    let child: ReturnType<typeof spawn> | undefined;
    let exit: Promise<unknown> | undefined;
    let logs = "";
    try {
      const [relayPort, devicePort, mcpPort] = await Promise.all([
        port(relay),
        port(heldDevice),
        port(heldMcp),
      ]);
      const config = join(dir, "hub.json");
      const devices = join(dir, "state.json");
      writeFileSync(
        config,
        JSON.stringify({
          origin,
          realm: "hooshix-hub",
          deviceClientId: "hooshix-device",
          browserApprovalClientId: "hooshix-browser-approval",
          relayPort,
          devicePort,
          mcpPort,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        devices,
        JSON.stringify({ version: 1, devices: [], claims: [] }),
        { mode: 0o600 },
      );
      await Promise.all([close(heldDevice), close(heldMcp)]);
      child = spawn(
        process.execPath,
        [
          fileURLToPath(
            new URL("../../out/server/start-hub.js", import.meta.url),
          ),
        ],
        {
          env: {
            HOOSHIX_HUB_CONFIG_FILE: config,
            HOOSHIX_PILOT_DEVICE_STATE: devices,
            HOOSHIX_PUBLIC_ACCOUNTS: "1",
            HOOSHIX_MCP_OFFLINE_ACCESS: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      exit = once(child, "exit");
      child.stderr?.setEncoding("utf8").on("data", (part) => {
        logs = (logs + part).slice(-2000);
      });
      const output = child.stdout!;
      await Promise.race([
        once(output, "data"),
        exit.then(() => {
          throw new Error("Launcher exited before readiness: " + logs);
        }),
      ]);
      const local = "http://127.0.0.1:" + mcpPort;
      const metadata = async (path: string) => {
        const r = await fetch(local + path, {
          signal: AbortSignal.timeout(2000),
        });
        assert.equal(r.status, 200);
        return r.json();
      };
      assert.deepEqual(
        (await metadata("/.well-known/oauth-protected-resource/mcp"))
          .scopes_supported,
        ["offline_access", ...scopes],
      );
      assert.deepEqual(
        (await metadata("/realms/hooshix-hub/.well-known/openid-configuration"))
          .scopes_supported,
        ["openid", "offline_access", ...scopes],
      );
      assert.deepEqual(
        (
          await metadata(
            "/.well-known/oauth-authorization-server/realms/hooshix-hub",
          )
        ).scopes_supported,
        ["openid", "offline_access", ...scopes],
      );
      assert.equal(statSync(join(dir, "projects.sqlite")).mode & 0o777, 0o600);
      const token = await new SignJWT({ scope: scopes.join(" ") })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: "fixture" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject("a6ab95de-a546-4da9-be7c-99fb129f2c0f")
        .setIssuedAt()
        .setExpirationTime("2 minutes")
        .sign(privateKey);
      const result = await fetch(local + "/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(result.status, 200);
      const names = (await result.json()).result.tools
        .map((tool: { name: string }) => tool.name)
        .sort();
      assert.deepEqual(names, [
        "checkpoint_list",
        "checkpoint_save",
        "device_status",
        "help",
        "project_archive",
        "project_context",
        "project_create",
        "project_delete",
        "project_list",
        "project_memory_create",
        "project_memory_delete",
        "project_memory_get",
        "project_memory_list",
        "project_memory_update",
        "project_overview",
        "project_rename",
        "project_search",
        "task_archive",
        "task_list",
        "task_upsert",
        "terminal",
      ]);
    } finally {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exit;
      }
      await Promise.all([close(relay), close(heldDevice), close(heldMcp)]);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
