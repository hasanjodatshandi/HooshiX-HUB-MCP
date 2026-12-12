import type { createLocalProjectFolders } from "./project-folders.cjs";

type MutationGrant = {
  projectId: string;
  folderGrantId: string;
  expiresAt: number;
  skipLocalConfirmation?: boolean;
};

// The hub flag skips the prompt, not the current trusted folder or Execute grant.
export async function resolveProjectMutation(
  folders: ReturnType<typeof createLocalProjectFolders>,
  namespace: string,
  request: MutationGrant,
  current: () => boolean,
  confirm: (root: string) => Promise<boolean>,
) {
  const { projectId, folderGrantId, expiresAt } = request;
  const canContinue = () =>
    current() && folders.canExecute(namespace, projectId, folderGrantId);
  const canWrite = () => Date.now() < expiresAt && canContinue();
  if (!canWrite()) return undefined;
  const root = await folders.resolve(namespace, projectId, folderGrantId);
  if (!root || !canWrite()) return undefined;
  if (request.skipLocalConfirmation !== true && !(await confirm(root)))
    return undefined;
  if (
    !canWrite() ||
    (await folders.resolve(namespace, projectId, folderGrantId)) !== root ||
    !canWrite()
  )
    return undefined;
  return { root, canWrite, canContinue };
}
