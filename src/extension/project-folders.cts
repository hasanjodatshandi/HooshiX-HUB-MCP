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
};

// Store absolute folder locations locally; publish only opaque folder grants to the hub.
export function createLocalProjectFolders() {
  const accounts = new Map<string, Map<string, Selection>>();
  const pending = new Map<string, object>();
  const keyFor = (account: string, projectId: string) =>
    JSON.stringify([account, projectId]);
  let epoch = 0;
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
