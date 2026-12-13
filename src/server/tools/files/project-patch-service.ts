import { randomUUID } from "node:crypto";
import {
  parseProjectPatches,
  type ProjectPatch,
} from "../../../shared/project-patch-rules.cjs";
import type { DeviceJobResult, DeviceOperation } from "../../device-jobs.js";

type Grant = {
  projectId: string;
  folderGrantId: string;
  deviceBindingId: string;
};
type ErrorResult = { error: string };
type Planned = {
  path: string;
  before: string;
  after: string;
  line: number;
  beforeBytes: number;
  afterBytes: number;
};
type Report = Planned | { path: string; error: string };
type RecordState = {
  account: string;
  grant: Grant;
  patches: ProjectPatch[];
  digests: string[];
  expiresAt: number;
  claim?: { requestId: string; result: Promise<DeviceJobResult> };
};
const errors = new Set([
  "invalid_input",
  "file_unavailable",
  "file_changed",
  "no_match",
  "multiple_matches",
  "file_too_large_or_invalid",
  "project_execution_required",
  "approval_denied",
  "file_has_unsaved_changes",
  "unsupported_platform",
]);
const sha = /^[a-f0-9]{64}$/;
function isObject(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function parseFiles(raw: unknown, patches: ProjectPatch[], preview: boolean) {
  if (!isObject(raw)) return;
  if (typeof raw.error === "string" && errors.has(raw.error))
    return { error: raw.error };
  if (!Array.isArray(raw.files) || raw.files.length !== patches.length) return;
  const files: Array<Report | { path: string; applied: true }> = [];
  for (const [i, patch] of patches.entries()) {
    const row: unknown = raw.files[i];
    if (!isObject(row) || row.path !== patch.path) return;
    if (typeof row.error === "string" && errors.has(row.error)) {
      files.push({ path: patch.path, error: row.error });
    } else if (!preview && row.applied === true) {
      files.push({ path: patch.path, applied: true });
    } else if (
      preview &&
      typeof row.before === "string" &&
      sha.test(row.before) &&
      typeof row.after === "string" &&
      sha.test(row.after) &&
      typeof row.line === "number" &&
      Number.isSafeInteger(row.line) &&
      row.line > 0 &&
      typeof row.beforeBytes === "number" &&
      Number.isSafeInteger(row.beforeBytes) &&
      row.beforeBytes >= 0 &&
      typeof row.afterBytes === "number" &&
      Number.isSafeInteger(row.afterBytes) &&
      row.afterBytes >= 0
    ) {
      files.push({
        path: patch.path,
        before: row.before,
        after: row.after,
        line: row.line,
        beforeBytes: row.beforeBytes,
        afterBytes: row.afterBytes,
      });
    } else return;
  }
  return { files };
}

// Bind previews to the exact account, project, device and folder grant. Keep a bounded replay receipt.
export function createProjectPatchService(options: {
  now(): number;
  getGrant(
    account: string,
    projectId: string,
    deviceId?: string,
  ): Grant | ErrorResult | Promise<Grant | ErrorResult>;
  approvalReady?(account: string, deviceId: string): boolean;
  dispatch<R extends DeviceJobResult>(
    account: string,
    op: DeviceOperation<R>,
    timeout?: number,
    deviceId?: string,
  ): Promise<R | { error: "device_unavailable" }>;
}) {
  const previews = new Map<string, RecordState>();
  const prune = () => {
    for (const [id, state] of previews)
      if (state.expiresAt <= options.now()) previews.delete(id);
  };
  return {
    async previewProjectPatch(
      account: string,
      projectId: string,
      raw: unknown,
      deviceId?: string,
    ) {
      const patches = parseProjectPatches(raw);
      if (!patches || Buffer.byteLength(JSON.stringify(patches)) > 32_768)
        return { error: "invalid_input" };
      prune();
      if (
        previews.size >= 256 ||
        [...previews.values()].filter((x) => x.account === account).length >= 16
      )
        return { error: "preview_capacity" };
      const grant = await options.getGrant(account, projectId, deviceId);
      if ("error" in grant) return grant;
      const response = await options.dispatch(
        account,
        {
          name: "project_preview_patch",
          input: { projectId, folderGrantId: grant.folderGrantId, patches },
          journalInput: { projectId, paths: patches.map((x) => x.path) },
          parseResult: (raw) => parseFiles(raw, patches, true),
        },
        undefined,
        grant.deviceBindingId,
      );
      if ("error" in response) return response;
      const current = await options.getGrant(
        account,
        projectId,
        grant.deviceBindingId,
      );
      if (
        "error" in current ||
        current.deviceBindingId !== grant.deviceBindingId ||
        current.folderGrantId !== grant.folderGrantId
      )
        return { error: "project_execution_required" };
      const applicable: ProjectPatch[] = [],
        digests: string[] = [];
      const files = response.files.map((row, i) => {
        if (!("before" in row)) return row;
        const patch = patches[i]!;
        applicable.push(patch);
        digests.push(row.before);
        const { path, line, beforeBytes, afterBytes } = row;
        return { path, line, beforeBytes, afterBytes, change: patch };
      });
      if (!applicable.length) return { previewId: null, files };
      prune();
      if (
        previews.size >= 256 ||
        [...previews.values()].filter((x) => x.account === account).length >= 16
      )
        return { error: "preview_capacity" };
      const previewId = randomUUID();
      const expiresAt = options.now() + 300_000;
      previews.set(previewId, {
        account,
        grant,
        patches: applicable,
        digests,
        expiresAt,
      });
      return { previewId, expiresAt, files };
    },
    async applyProjectPatch(
      account: string,
      projectId: string,
      previewId: string,
      requestId: string,
    ) {
      prune();
      const state = previews.get(previewId);
      if (
        !state ||
        state.account !== account ||
        state.grant.projectId !== projectId
      )
        return { error: "preview_unavailable" };
      const claim = state.claim;
      if (claim)
        return claim.requestId === requestId
          ? claim.result
          : { error: "preview_already_claimed" };
      const current = await options.getGrant(
        account,
        projectId,
        state.grant.deviceBindingId,
      );
      if ("error" in current) return current;
      if (
        current.deviceBindingId !== state.grant.deviceBindingId ||
        current.folderGrantId !== state.grant.folderGrantId
      )
        return { error: "preview_unavailable" };
      if (state.claim)
        return state.claim.requestId === requestId
          ? state.claim.result
          : { error: "preview_already_claimed" };
      if (previews.get(previewId) !== state || state.expiresAt <= options.now())
        return { error: "preview_unavailable" };
      if (
        options.approvalReady &&
        !options.approvalReady(account, current.deviceBindingId)
      )
        return { error: "patch_approval_client_not_ready" };
      const expiresAt = Math.min(state.expiresAt, options.now() + 85_000);
      const { patches, digests } = state;
      const result = Promise.resolve().then(async () => {
        try {
          const response = await options.dispatch(
            account,
            {
              name: "project_apply_patch",
              input: {
                projectId,
                folderGrantId: current.folderGrantId,
                patches,
                digests,
                expiresAt,
              },
              journalInput: {
                projectId,
                previewId,
                requestId,
                paths: patches.map((x) => x.path),
              },
              parseResult: (raw) => parseFiles(raw, patches, false),
            },
            95_000,
            current.deviceBindingId,
          );
          if ("error" in response && response.error === "device_unavailable")
            return { error: "patch_outcome_unknown", requestId };
          return { ...response, requestId };
        } catch {
          return { error: "patch_outcome_unknown", requestId };
        }
      });
      state.claim = { requestId, result };
      state.expiresAt = options.now() + 3_600_000;
      return result;
    },
  };
}
