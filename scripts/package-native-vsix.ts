/**
 * Packages a VSIX for the requested OS and CPU after the extension is built.
 * macOS and Windows require their already compiled target-native writer. This script
 * does not publish an extension or change the project's source version.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { createRequire } from "node:module";

const [version, explicitVsce, explicitTarget] = process.argv.slice(2);
if (!version || !/^\d+\.\d+\.\d+$/.test(version))
  throw new Error(
    "Usage: node scripts/package-native-vsix.ts <version> [path-to-vsce-cli] [target]",
  );
const [platform, arch] = explicitTarget
  ? explicitTarget.split("-")
  : [process.platform, process.arch];
if (explicitTarget && explicitTarget !== platform + "-" + arch)
  throw new Error("Invalid target");
if (
  !["linux", "win32", "darwin"].includes(platform) ||
  !["x64", "arm64"].includes(arch)
)
  throw new Error("Unsupported platform or CPU architecture");

const root = process.cwd();
const target = platform + "-" + arch;
const nativeName =
  "hooshix-native-file-writer" + (platform === "win32" ? ".exe" : "");
const binary = join(root, "out", "extension", "native", nativeName);
const outFile = join(root, "hooshix-" + version + "-" + target + ".vsix");
if (existsSync(outFile))
  throw new Error("This VSIX already exists: " + outFile);
if (platform !== "linux" && !existsSync(binary))
  throw new Error("Run npm run build:native-writer on this target first.");

const require = createRequire(import.meta.url);
function resolveVsce() {
  const pkgPath = require.resolve("@vscode/vsce/package.json");
  const metadata = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    bin: string | Record<string, string>;
  };
  const entry =
    typeof metadata.bin === "string" ? metadata.bin : metadata.bin.vsce;
  if (!entry) throw new Error("Unable to find the vsce CLI.");
  return join(dirname(pkgPath), entry);
}
const vsce = explicitVsce ? resolve(explicitVsce) : resolveVsce();
const assetDirectories = new Set([
  "native",
  "runtime",
  "windows-build-v1",
  "node_modules",
]);
function copyCompiledModules(source: string, destination: string) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory() && !assetDirectories.has(entry.name)) {
      copyCompiledModules(from, to);
    } else if (entry.isFile() && entry.name.endsWith(".cjs")) {
      copyFileSync(from, to);
    }
  }
}
const stage = mkdtempSync(join(tmpdir(), "hooshix-vsix-"));
try {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify(
      {
        ...manifest,
        version,
        description:
          "Connect VS Code to HooshiX Hub and work with files in an approved folder.",
      },
      null,
      2,
    ),
  );
  mkdirSync(join(stage, "out", "extension"), { recursive: true });
  for (const name of [
    "connection-config.json",
    "device-job-config.json",
    "extension.cjs",
  ]) {
    copyFileSync(join(root, "out", name), join(stage, "out", name));
  }
  for (const directory of ["extension", "shared"])
    copyCompiledModules(
      join(root, "out", directory),
      join(stage, "out", directory),
    );
  const ormDependencies = join("out", "extension", "runner", "node_modules");
  cpSync(join(root, ormDependencies), join(stage, ormDependencies), {
    recursive: true,
  });
  if (target === "linux-x64" || target === "win32-x64") {
    const runtimeInput = join(root, "out", "extension", "runtime");
    const runtimeOutput = join(stage, "out", "extension", "runtime");
    const runtimeBinary = platform === "win32" ? "node.exe" : "node";
    if (!existsSync(join(runtimeInput, runtimeBinary)))
      throw new Error(
        "Stage the bundled runtime first: python3 scripts/stage-runner-runtime.py " +
          target,
      );
    mkdirSync(runtimeOutput, { recursive: true });
    for (const file of [runtimeBinary, "node.sha256", "NODE-LICENSE.txt"])
      copyFileSync(join(runtimeInput, file), join(runtimeOutput, file));
  }
  if (!existsSync(binary))
    throw new Error("Build the native file writer for this target first.");
  const nativeDir = join(stage, "out", "extension", "native");
  mkdirSync(nativeDir, { recursive: true });
  copyFileSync(binary, join(nativeDir, nativeName));
  if (platform === "win32") {
    const launcher = "hooshix-runner-launcher.exe";
    copyFileSync(join(dirname(binary), launcher), join(nativeDir, launcher));
  }
  if (platform === "linux" || platform === "win32") {
    const smoke = spawnSync(
      process.execPath,
      [join(root, "scripts", "verify-runner-worker.ts"), stage, platform],
      { stdio: "inherit" },
    );
    if (smoke.error) throw smoke.error;
    if (smoke.status !== 0)
      throw new Error("Packaged Runner startup check failed");
  }
  const packaged = spawnSync(
    process.execPath,
    [
      vsce,
      "package",
      "--target",
      target,
      "--no-dependencies",
      "--allow-missing-repository",
      "--skip-license",
      "--out",
      outFile,
    ],
    { cwd: stage, stdio: "inherit" },
  );
  if (packaged.error) throw packaged.error;
  if (packaged.status !== 0 || !existsSync(outFile))
    throw new Error("VSIX packaging failed.");
  console.log(outFile);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
