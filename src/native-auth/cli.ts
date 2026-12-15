import { configuredOutboundSender } from "./infrastructure/local-outbound-mail.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readIdentityConfig } from "./config.js";
import { NativeAuthStore } from "./infrastructure/sqlite-store.js";
import {
  generateIdentityKeys,
  readIdentityKeys,
} from "./infrastructure/keys.js";
import { createNativeIdentity } from "./server.js";
import { finishPurgedAccounts } from "./application/account-deletions.js";
import { pollAccountDeletions } from "../server/account-deletions.js";
const cfg = readIdentityConfig();
const store = await NativeAuthStore.open(cfg.dataDir);
if (process.argv[2] === "bootstrap") {
  try {
    const email = process.argv[3] ?? "";
    const name = process.argv[4] ?? "";
    let password = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      password += String(chunk);
      if (Buffer.byteLength(password) > 256)
        throw new Error("Password too long");
    }
    if (!existsSync(join(cfg.dataDir, "keys.json")))
      generateIdentityKeys(cfg.dataDir);
    await store.addAccount(email, name, password, true);
    process.stdout.write("First identity administrator created.\n");
  } finally {
    await store.close();
  }
} else {
  if (process.env.HOOSHIX_NATIVE_AUTH_START !== "1") {
    await store.close();
    throw new Error(
      "Native identity is opt-in. Set HOOSHIX_NATIVE_AUTH_START=1 on a separate staging instance.",
    );
  }
  const emailSender = configuredOutboundSender(process.env);
  if (cfg.allowRegistration && !emailSender) {
    await store.close();
    throw new Error(
      "Public registration requires a configured native email sender",
    );
  }
  const deviceStatePath =
    process.env.HOOSHIX_NATIVE_AUTH_DEVICE_STATE ??
    process.env.HOOSHIX_PILOT_DEVICE_STATE;
  const { app } = createNativeIdentity(
    cfg,
    store,
    readIdentityKeys(cfg.dataDir),
    {
      ...(emailSender ? { emailSender } : {}),
      ...(deviceStatePath ? { deviceStatePath } : {}),
    },
  );
  const server = app.listen(cfg.port, "127.0.0.1", () =>
    console.log("Native HooshiX identity listening on loopback"),
  );
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  const stopDeletionPoll = deviceStatePath
    ? pollAccountDeletions(
        () => finishPurgedAccounts(store, deviceStatePath),
        "Identity",
      )
    : undefined;
  let gc = setInterval(() => {
    void store.gc().catch(() => console.error("Identity cleanup failed"));
  }, 300_000);
  gc.unref();
  for (const event of ["SIGINT", "SIGTERM"] as const)
    process.once(event, () =>
      server.close(async () => {
        clearInterval(gc);
        await stopDeletionPoll?.();
        await store.close();
      }),
    );
}
