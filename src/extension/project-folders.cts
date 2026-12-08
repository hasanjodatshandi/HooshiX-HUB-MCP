import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, parse } from "node:path";

export type ProjectFolderMode = "plan" | "design" | "execute";

type Selection = {
  folderGrantId: string;
  root: string;
  device: bigint;
  inode: bigint;
  mode: ProjectFolderMode;
  confirmed?: boolean;
};

// Store absolute folder locations locally; publish only opaque folder grants to the hub.
export function createLocalProjectFolders() {
  const accounts = new Map<string, Map<string, Selection>>();
  const pending = new Map<string, object>();
  const keyFor = (account: string, projectId: string) =>
    JSON.stringify([account, projectId]);
  let epoch = 0;
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const modeOk = (value: unknown): value is ProjectFolderMode =>
    value === "plan" || value === "design" || value === "execute";
  return {
    // Call only after a trusted local folder selection. Do not feed this method model input.
    async select(
      account: string,
      projectId: string,
      selectedPath: string,
      mode: ProjectFolderMode = "plan",
    ): Promise<string | undefined> {
      if (!account || !projectId || !isAbsolute(selectedPath)) return undefined;
      const key = keyFor(account, projectId);
      const selection = {};
      const currentEpoch = epoch;
      pending.set(key, selection);
      try {
        const root = await realpath(selectedPath);
        if (root === parse(root).root || dirname(root) === root)
          return undefined;
        const info = await stat(root, { bigint: true });
        if (
          !info.isDirectory() ||
          epoch !== currentEpoch ||
          pending.get(key) !== selection
        )
          return undefined;
        const projects = accounts.get(account) ?? new Map<string, Selection>();
        accounts.set(account, projects);
        const folderGrantId = randomUUID();
        projects.set(projectId, {
          folderGrantId,
          root,
          device: info.dev,
          inode: info.ino,
          mode,
        });
        return folderGrantId;
      } catch {
        return undefined;
      } finally {
        if (pending.get(key) === selection) pending.delete(key);
      }
    },
    // Persist only selections acknowledged by the hub, never one awaiting confirmation.
    confirm(
      account: string,
      projectId: string,
      folderGrantId: string,
    ): boolean {
      const current = accounts.get(account)?.get(projectId);
      if (!current || current.folderGrantId !== folderGrantId) return false;
      current.confirmed = true;
      return true;
    },
    snapshot(account: string): string {
      const selections = Array.from(accounts.get(account) ?? [])
        .filter(([, entry]) => entry.confirmed && entry.inode > 0n)
        .map(([projectId, { folderGrantId, root, device, inode, mode }]) => ({
          projectId,
          folderGrantId,
          root,
          device: device.toString(),
          inode: inode.toString(),
          mode,
        }));
      return JSON.stringify({ version: 1, account, selections });
    },
    // The local path and filesystem identity are checked again by resolve before use.
    restore(account: string, raw: string | undefined) {
      accounts.delete(account);
      if (!raw) return;
      try {
        const payload = JSON.parse(raw);
        if (
          payload?.version !== 1 ||
          payload.account !== account ||
          !Array.isArray(payload.selections)
        )
          return;
        const projects = new Map<string, Selection>();
        for (const entry of payload.selections) {
          if (
            !entry ||
            typeof entry !== "object" ||
            typeof entry.projectId !== "string" ||
            !uuid.test(entry.projectId) ||
            typeof entry.folderGrantId !== "string" ||
            !uuid.test(entry.folderGrantId) ||
            typeof entry.root !== "string" ||
            !isAbsolute(entry.root) ||
            entry.root === parse(entry.root).root ||
            typeof entry.device !== "string" ||
            !/^\d{1,20}$/.test(entry.device) ||
            typeof entry.inode !== "string" ||
            !/^[1-9]\d{0,19}$/.test(entry.inode) ||
            !modeOk(entry.mode) ||
            projects.has(entry.projectId)
          )
            return;
          projects.set(entry.projectId, {
            folderGrantId: entry.folderGrantId,
            root: entry.root,
            device: BigInt(entry.device),
            inode: BigInt(entry.inode),
            mode: entry.mode,
            confirmed: true,
          });
        }
        if (projects.size) accounts.set(account, projects);
      } catch {
        // Malformed or unavailable saved entries grant no access.
      }
    },
    // A grant belongs to one project and cannot be substituted into another request.
    async resolve(
      account: string,
      projectId: string,
      folderGrantId: string,
    ): Promise<string | undefined> {
      const entry = accounts.get(account)?.get(projectId);
      if (!entry || entry.folderGrantId !== folderGrantId) return undefined;
      try {
        const root = await realpath(entry.root);
        const info = await stat(root, { bigint: true });
        return root === entry.root &&
          info.isDirectory() &&
          info.dev === entry.device &&
          info.ino === entry.inode &&
          accounts.get(account)?.get(projectId) === entry
          ? root
          : undefined;
      } catch {
        return undefined;
      }
    },
    canExecute(account: string, projectId: string, folderGrantId: string) {
      const current = accounts.get(account)?.get(projectId);
      return (
        current?.folderGrantId === folderGrantId && current.mode === "execute"
      );
    },
    clear(account: string, projectId: string) {
      pending.delete(keyFor(account, projectId));
      const projects = accounts.get(account);
      projects?.delete(projectId);
      if (projects?.size === 0) accounts.delete(account);
    },
    clearAll() {
      epoch++;
      accounts.clear();
      pending.clear();
    },
  };
}
