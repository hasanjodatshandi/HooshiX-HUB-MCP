// Isolated MCP composition with ephemeral keys and one fixed inert operation.
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPair, SignJWT } from "jose";
import { createMcpServer } from "../../out/mcp-server.js";
import type { DeviceOperation } from "../../out/server/device-jobs.js";
import { backgroundOperations } from "../../out/server/job-operations.js";
import type { ToolServices } from "../../out/server/tools/register-tools.js";

const [mode, database, port] = process.argv.slice(2);
const jobId = "2ebd2864-94ae-4a14-9c70-75859883fb55";
const operation = "fixture_progress";
const issuer = "https://runner-fixture.invalid";
const resource = "https://runner-fixture.invalid/mcp";
const scope = "mcp:status:read";
const owner = "fixture-owner";
const other = "fixture-other";
const report = (message: object) => process.send?.(message);

if (mode === "client") {
  const [token] = await once(process, "message");
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "start_background_job",
        arguments: { operation, input: {} },
      },
    }),
    signal: AbortSignal.timeout(3000),
  });
  const reply = await response.json();
  if (!response.ok || reply.result?.isError || !reply.result?.structuredContent)
    throw new Error("Fixture submit failed.");
  if (process.send)
    process.send(
      { kind: "submitted", job: reply.result.structuredContent },
      () => process.disconnect(),
    );
} else if (mode === "hub" || mode === "worker") {
  const db = new DatabaseSync(database!);
  db.exec(
    "PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT NOT NULL, phase TEXT NOT NULL, progress INTEGER NOT NULL, starts INTEGER NOT NULL, worker INTEGER, output TEXT) STRICT;",
  );
  if (mode === "hub") {
    const read = db.prepare(
      "SELECT phase, progress, starts, worker, output FROM jobs WHERE owner=? AND id=?",
    );
    const submit = db.prepare(
      "INSERT INTO jobs VALUES (?, ?, 'queued', 0, 0, NULL, NULL) ON CONFLICT(id) DO NOTHING",
    );
    type Definition = NonNullable<ReturnType<typeof backgroundOperations.get>>;
    const fixtureOperations = backgroundOperations as Map<string, Definition>;
    fixtureOperations.clear();
    fixtureOperations.set(operation, {
      scope,
      parse(input) {
        if (
          !input ||
          typeof input !== "object" ||
          Object.keys(input).length !== 0
        )
          return undefined;
        return { name: operation, input: {}, parseResult: () => undefined };
      },
      formatResult(result) {
        const sample = result as Record<string, unknown>;
        return {
          content: [
            {
              type: "text",
              text: "Experimental result; no external operation.",
            },
          ],
          structuredContent: sample,
        };
      },
    });
    const adapter: NonNullable<ToolServices["hub"]> = {
      projectScopedFiles: false,
      localOrigin: () => undefined,
      statusCredential: () => undefined,
      async submitBackgroundJob(subject: string, work: DeviceOperation) {
        if (subject !== owner || work.name !== operation) return undefined;
        submit.run(jobId, subject);
        const row = read.get(subject, jobId)!;
        return { jobId, operation, status: row.phase as "queued" | "running" };
      },
      async backgroundJobResult(subject, id) {
        const row = read.get(subject, id);
        // Keep the production result shape: progress and output here are fixture-only data.
        if (!row) return undefined;
        return { operation, status: row.phase as "complete", result: row };
      },
    };
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const sign = (subject: string) =>
      new SignJWT({ scope })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime("2 minutes")
        .sign(privateKey);
    const [token, otherToken] = await Promise.all([sign(owner), sign(other)]);
    const app = createMcpServer({
      resource,
      issuer,
      allowedSubjects: [owner, other],
      resolveKey: async () => publicKey,
      services: { hub: adapter },
    });
    const server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Fixture address unavailable.");
      report({ kind: "ready", port: address.port, token, otherToken });
    });
  } else {
    const claim = db.prepare(
      "UPDATE jobs SET phase='running', worker=?, starts=starts+1, progress=25 WHERE owner=? AND id=? AND phase='queued'",
    );
    const step = db.prepare(
      "UPDATE jobs SET phase=?, progress=?, output=? WHERE owner=? AND id=? AND phase='running' AND worker=?",
    );
    const claimed = Number(claim.run(process.pid, owner, jobId).changes) === 1;
    process.on("message", (action) => {
      if (!claimed) return;
      if (action === "advance") {
        if (
          Number(
            step.run(
              "running",
              75,
              "Sample checkpoint",
              owner,
              jobId,
              process.pid,
            ).changes,
          ) !== 1
        )
          throw new Error("Fixture worker lost its claim.");
        report({ kind: "progress", progress: 75 });
      } else if (action === "finish") {
        if (
          Number(
            step.run(
              "complete",
              100,
              "Sample complete",
              owner,
              jobId,
              process.pid,
            ).changes,
          ) !== 1
        )
          throw new Error("Fixture worker lost its claim.");
        report({ kind: "finished" });
      }
    });
    report({ kind: "claim", claimed });
  }
} else {
  throw new Error("Unsupported fixture mode.");
}
