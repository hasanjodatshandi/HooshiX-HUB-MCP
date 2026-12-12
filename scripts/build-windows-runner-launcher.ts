import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const arch = process.argv[2] ?? "x64";
if (arch !== "x64" && arch !== "arm64") throw new Error("Use x64 or arm64.");
const out = join("out", "extension", "native");
mkdirSync(out, { recursive: true });
const built = spawnSync(
  "go",
  [
    "build",
    "-trimpath",
    "-ldflags=-H=windowsgui",
    "-o",
    join(out, "hooshix-runner-launcher.exe"),
    "native/windows-runner-launcher/main_windows.go",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      GOOS: "windows",
      GOARCH: arch === "x64" ? "amd64" : "arm64",
      CGO_ENABLED: "0",
    },
  },
);
if (built.error) throw built.error;
if (built.status !== 0)
  throw new Error("Windows Runner launcher build failed.");
