import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";

export async function makeFixtureRpc(
  options: Pick<Parameters<typeof createMcpServer>[0], "services">,
) {
  const issuer = "https://issuer.invalid",
    resource = "https://resource.invalid/mcp";
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const caps = {
    enableFileReads: true,
    enableFileWrites: true,
    enableFileEdits: true,
    enableFileListings: true,
    enableFileDeletes: true,
  };
  const makeToken = (subject: string, scope: string) =>
    new SignJWT({ scope })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setSubject(subject)
      .setIssuer(issuer)
      .setAudience(resource)
      .setIssuedAt()
      .setExpirationTime("2 minutes")
      .sign(privateKey);
  const baseScopes = "mcp:status:read mcp:projects:read";
  const allScopes =
    baseScopes +
    " mcp:files:read mcp:files:list mcp:files:write mcp:files:edit mcp:files:delete";
  const tokens = {
    owner: await makeToken("owner", allScopes),
    other: await makeToken("other", allScopes),
    readonly: await makeToken(
      "owner",
      baseScopes + " mcp:files:read mcp:files:list",
    ),
  };
  const server = createMcpServer({
    issuer,
    resource,
    allowedSubjects: ["owner", "other"],
    resolveKey: async () => publicKey,
    ...options,
    ...caps,
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url =
    "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp";
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    async call(
      name: string,
      args: object,
      actor: keyof typeof tokens = "owner",
    ) {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + tokens[actor],
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
        signal: AbortSignal.timeout(3200),
      });
      assert.equal(response.status, 200);
      const data = await response.json();
      if (data.error) return { error: "tool_unavailable" };
      if (data.result?.isError) {
        const reason = data.result.content[0].text;
        if (/^[a-z_]+$/.test(reason))
          assert.deepEqual(
            data.result.structuredContent,
            { error: reason },
            name,
          );
        return { error: reason };
      }
      return data.result?.structuredContent;
    },
  };
}
