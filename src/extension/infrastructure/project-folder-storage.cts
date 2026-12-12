import {
  forgetRunnerWorkFolder,
  saveRunnerWorkFolder,
} from "../runner/work-folder-grant.cjs";
import { publishRunnerGrants } from "../runner/project-grants.cjs";
import { createHash } from "node:crypto";
import type vscode = require("vscode");
import type { createLocalProjectFolders } from "../project-folders.cjs";

export const projectNamespace = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export function createProjectFolderStorage(
  secrets: vscode.SecretStorage,
  secretKey: string,
  projectFolders: ReturnType<typeof createLocalProjectFolders>,
  runnerStorage?: string,
) {
  let folderSecretWrites: Promise<void> = Promise.resolve();
  let restoreEpoch = 0;
  const savedProjectFoldersKey = (token: string) =>
    secretKey + ":project-folders:" + projectNamespace(token);

  function queueFolderSecretWrite(action: () => PromiseLike<void>) {
    const operation = folderSecretWrites.then(action);
    folderSecretWrites = operation.catch(() => undefined);
    return operation;
  }

  function persistProjectFolders(token: string) {
    const snapshot = projectFolders.snapshot(projectNamespace(token));
    return queueFolderSecretWrite(async () => {
      await secrets.store(savedProjectFoldersKey(token), snapshot);
      if (runnerStorage) await publishRunnerGrants(runnerStorage, snapshot);
    });
  }

  function forgetProjectFolders(token: string) {
    invalidate();
    return queueFolderSecretWrite(async () => {
      await secrets.delete(savedProjectFoldersKey(token));
      if (runnerStorage) {
        await forgetRunnerWorkFolder(runnerStorage);
        await publishRunnerGrants(
          runnerStorage,
          projectFolders.snapshot(projectNamespace(token)),
        );
      }
    });
  }

  function invalidate() {
    restoreEpoch++;
    projectFolders.clearAll();
  }

  return {
    epoch: () => restoreEpoch,
    invalidate,
    persist: persistProjectFolders,
    setRunnerWorkFolder(token: string, root: string) {
      return queueFolderSecretWrite(async () => {
        if (runnerStorage)
          await saveRunnerWorkFolder(runnerStorage, token, root);
      });
    },
    clearRunnerWorkFolder() {
      return queueFolderSecretWrite(async () => {
        if (runnerStorage) await forgetRunnerWorkFolder(runnerStorage);
      });
    },
    forget: forgetProjectFolders,
    async load(token: string) {
      return Promise.resolve(secrets.get(savedProjectFoldersKey(token))).catch(
        () => undefined,
      );
    },
    restore(token: string, saved: string | undefined) {
      projectFolders.restore(projectNamespace(token), saved);
    },
    watch(deviceToken: () => string | undefined) {
      return secrets.onDidChange(({ key }) => {
        const token = deviceToken();
        if (!token || key !== savedProjectFoldersKey(token)) return;
        void Promise.resolve(secrets.get(key))
          .catch(() => undefined)
          .then((raw) => {
            if (!raw && deviceToken() === token) invalidate();
          });
      });
    },
  };
}

export type ProjectFolderStorage = ReturnType<
  typeof createProjectFolderStorage
>;
