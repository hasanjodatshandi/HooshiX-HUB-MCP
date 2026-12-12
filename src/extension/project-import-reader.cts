import { posix } from "node:path";
import { readApprovedFile } from "./file-reader.cjs";

const sourceSuffix = /\.[cm]?[jt]sx?$/i;
const extensions = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
];
const maxDepth = 2,
  maxResults = 12,
  maxFiles = 6,
  maxCandidates = 60;
const sourceScanBytes = 8192,
  dependencyBytes = 2048;

// Recognize one-line static imports and re-exports; do not evaluate source or resolve packages.
export function staticImports(source: string) {
  const match =
    /^[\t ]*(?:import[\t ]+(?:(?:type[\t ]+)?[\w$*{}, \t]+?[\t ]+from[\t ]+)?|export[\t ]+(?:type[\t ]+)?[\w$*{}, \t]+?[\t ]+from[\t ]+)(['"])([^'"\\\r\n]+)\1[\t ]*;?[\t ]*(?:\/\/.*)?$/;
  let quote = "",
    block = false;
  const specs: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (!quote && !block) {
      const found = line.match(match);
      if (found?.[2]) specs.push(found[2]);
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i],
        pair = line.slice(i, i + 2);
      if (block) {
        if (pair === "*/") {
          block = false;
          i++;
        }
        continue;
      }
      if (quote) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === quote) quote = "";
        continue;
      }
      if (pair === "//") break;
      if (pair === "/*") {
        block = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    }
    if ((quote === "'" || quote === '"') && !line.endsWith("\\")) quote = "";
  }
  return [...new Set(specs)];
}

type Entry = {
  from: string;
  specifier: string;
  depth: number;
  status: string;
  path?: string;
  text?: string;
  nextOffset?: number | null;
};

// Traverse a small set of authenticated project-local source paths with the protected reader.
export async function readProjectImportGraph(root: string, entry: string) {
  const imports: Entry[] = [];
  let importsTruncated = false,
    opens = 0,
    loaded = 0;
  if (!sourceSuffix.test(entry)) return { imports, importsTruncated };
  const seen = new Set([entry]);
  const pending = [{ path: entry, parents: [entry], depth: 0 }];
  while (pending.length) {
    const node = pending.shift()!;
    const size = node.depth === 0 ? sourceScanBytes : dependencyBytes;
    const source = await readApprovedFile(root, node.path, 0, size).catch(
      () => undefined,
    );
    if (!source) continue;
    if (source.nextOffset !== null) importsTruncated = true;
    const observed =
      source.nextOffset === null
        ? source.text
        : source.text.slice(0, source.text.lastIndexOf("\n") + 1);
    for (const specifier of staticImports(observed)) {
      if (imports.length >= maxResults) {
        importsTruncated = true;
        return { imports, importsTruncated };
      }
      const item = {
        from: node.path,
        specifier: specifier.slice(0, 240),
        depth: node.depth + 1,
      };
      if (
        specifier.length > 240 ||
        !/^\.\.?\//.test(specifier) ||
        /[\\%?#:]/.test(specifier)
      ) {
        imports.push({ ...item, status: "unsupported" });
        continue;
      }
      const target = posix.normalize(
        posix.join(posix.dirname(node.path), specifier),
      );
      if (
        target === ".." ||
        target.startsWith("../") ||
        posix.isAbsolute(target)
      ) {
        imports.push({ ...item, status: "unavailable" });
        continue;
      }
      if (
        item.depth > maxDepth ||
        loaded >= maxFiles ||
        opens >= maxCandidates
      ) {
        importsTruncated = true;
        continue;
      }
      const suffix = posix.extname(target).toLowerCase();
      const translated =
        suffix === ".js"
          ? [".ts", ".tsx"]
          : suffix === ".mjs"
            ? [".mts"]
            : suffix === ".cjs"
              ? [".cts"]
              : [];
      const candidates = sourceSuffix.test(target)
        ? [
            target,
            ...translated.map((ext) => target.slice(0, -suffix.length) + ext),
          ]
        : suffix
          ? []
          : [
              ...extensions.map((ext) => target + ext),
              ...extensions.map((ext) => posix.join(target, "index" + ext)),
            ];
      let matched = false;
      for (const path of candidates) {
        if (opens >= maxCandidates) {
          importsTruncated = true;
          break;
        }
        opens++;
        const child = await readApprovedFile(
          root,
          path,
          0,
          dependencyBytes,
        ).catch(() => undefined);
        if (!child) continue;
        matched = true;
        if (node.parents.includes(path))
          imports.push({ ...item, status: "cycle", path });
        else if (seen.has(path))
          imports.push({ ...item, status: "duplicate", path });
        else {
          loaded++;
          seen.add(path);
          imports.push({ ...item, status: "read", path, ...child });
          if (child.nextOffset !== null) importsTruncated = true;
          pending.push({
            path,
            parents: [...node.parents, path],
            depth: item.depth,
          });
        }
        break;
      }
      if (!matched)
        imports.push({
          ...item,
          status: candidates.length ? "unavailable" : "unsupported",
        });
    }
  }
  return { imports, importsTruncated };
}
