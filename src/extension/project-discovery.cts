import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { listApprovedDirectory } from "./directory-lister.cjs";
import { readApprovedFile } from "./file-reader.cjs";
import { parseListFilesInput } from "./list-files-rules.cjs";
import { discoveryOperation, discoveryPage, parseDiscoveryInput, type DiscoveryEntry, type DiscoveryInput } from "./project-discovery-rules.cjs";

const maxVisited = 500;
const maxMatches = 300;
const maxPages = 24;
const maxFilesRead = 120;
const maxDirectoriesToList = 1000;
const maxMillis = 3000;
const ignored = /^(?:node_modules|dist|out|build|coverage|vendor)$/i;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// A tiny basename glob, with no regular expression compiled from model input.
function nameMatches(pattern: string, value: string) {
  const pat = Array.from(pattern.toLowerCase());
  const name = Array.from(value.toLowerCase());
  let p = 0, n = 0, star = -1, restart = 0;
  while (n < name.length) {
    if (pat[p] === "?" || pat[p] === name[n]) { p++; n++; }
    else if (pat[p] === "*") { star = p++; restart = n; }
    else if (star >= 0) { p = star + 1; n = ++restart; }
    else return false;
  }
  while (pat[p] === "*") p++;
  return p === pat.length;
}

export async function discoverApprovedProject(root: string, input: DiscoveryInput, bindingTag: string) {
  if (!parseDiscoveryInput(input)) return { error: "invalid_input" };
  if (input.path.split("/").some(part => ignored.test(part)))
    return { error: "directory_unavailable" };
  const dirs = [{ path: input.path, level: 1 }];
  const hits: DiscoveryEntry[] = [];
  let visited = 0, pages = 0, searched = 0, skipped = 0;
  let truncated = false;
  const deadline = performance.now() + maxMillis;
  function full() {
    return visited >= maxVisited || hits.length >= maxMatches ||
      pages >= maxPages || performance.now() >= deadline;
  }
  scan: for (const dir of dirs) {
    let cursor: string | null = null;
    do {
      if (full()) { truncated = true; break scan; }
      pages++;
      const page = await listApprovedDirectory(root,
        { path: dir.path, ...(cursor ? { cursor } : {}) }, undefined,
        { scanLimit: maxDirectoriesToList, includeSize: true });
      if ("error" in page) {
        if (dir.level === 1 || page.error === "directory_changed" || page.error === "invalid_cursor") return page;
        skipped++;
        truncated = true;
        break;
      }
      for (const entry of page.entries) {
        if (visited >= maxVisited || hits.length >= maxMatches || performance.now() >= deadline) {
          truncated = true;
          break scan;
        }
        if (entry.kind === "directory" && ignored.test(entry.name)) continue;
        visited++;
        const path = dir.path === "." ? entry.name : dir.path + "/" + entry.name;
        if (!parseListFilesInput({ path })) { skipped++; truncated = true; continue; }
        if (entry.kind === "directory" && dir.level < input.depth)
          dirs.push({ path, level: dir.level + 1 });
        if (input.mode === "tree" || (input.mode === "find" && nameMatches(input.query!, entry.name))) {
          hits.push({ path, kind: entry.kind, ...(entry.size === undefined ? {} : { size: entry.size }) });
        } else if (input.mode === "search" && entry.kind === "file") {
          if (searched >= maxFilesRead) { truncated = true; break scan; }
          searched++;
          try {
            const { text, nextOffset } = await readApprovedFile(root, path);
            const lines = text.split(/\r\n|\n|\r/);
            if (nextOffset !== null) { lines.pop(); truncated = true; }
            for (const [i, line] of lines.entries()) {
              const at = line.indexOf(input.query!);
              if (at < 0) continue;
              const start = Math.max(0, at - 24);
              hits.push({ path, kind: "file", line: i + 1, excerpt: line.slice(start, start + 220) });
              if (hits.length >= maxMatches) { truncated = true; break scan; }
            }
          } catch { skipped++; }
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  const tag = createHash("sha256").update(JSON.stringify([
    bindingTag, input.mode, input.path, input.depth, input.query, hits, visited, skipped, truncated,
  ])).digest("hex");
  let offset = 0;
  if (input.cursor) {
    const [provided, number] = input.cursor.split(":");
    offset = Number(number);
    if (provided !== tag || offset % discoveryPage !== 0 || offset >= hits.length)
      return { error: "invalid_cursor" };
  }
  const next = offset + discoveryPage;
  return { entries: hits.slice(offset, next), visited, skipped, truncated,
    nextCursor: next < hits.length ? tag + ":" + next : null };
}

export const projectDiscoveryDeviceJob: DeviceJobHandler = {
  name: discoveryOperation,
  enabled: ({ resolveProjectRead }) => !!resolveProjectRead,
  async run(job, { resolveProjectRead }) {
    const finish = (result: Record<string, unknown>) => ({ result, delivery() {} });
    const data = job.operation.input;
    const input = parseDiscoveryInput(data);
    if (!input || !data || typeof data !== "object" || !("projectId" in data) ||
      typeof data.projectId !== "string" || !uuid.test(data.projectId) ||
      !("folderGrantId" in data) || typeof data.folderGrantId !== "string" || !uuid.test(data.folderGrantId))
      return finish({ error: "invalid_input" });
    const binding = { projectId: data.projectId, folderGrantId: data.folderGrantId };
    try {
      const root = await resolveProjectRead?.(binding);
      if (!root) return finish({ error: "directory_unavailable" });
      const result = await discoverApprovedProject(root, input, binding.projectId + ":" + binding.folderGrantId);
      return finish(await resolveProjectRead?.(binding) === root ? result : { error: "directory_unavailable" });
    } catch { return finish({ error: "directory_unavailable" }); }
  },
};
