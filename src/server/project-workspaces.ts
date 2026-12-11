import type { DatabaseSync } from "node:sqlite";

export type ProjectWorkspaceMode = "plan" | "design" | "execute";

export type ProjectWorkspaceBinding = {
  projectId: string;
  deviceBindingId: string;
  folderGrantId: string;
};

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function migrateProjectWorkspaceModes(db: DatabaseSync) {
  db.exec(
    "ALTER TABLE project_workspaces ADD COLUMN mode TEXT NOT NULL DEFAULT 'plan' CHECK (mode IN ('plan','design','execute')); PRAGMA user_version=4;",
  );
}

export function migrateProjectWorkspaces(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE project_workspaces (
      owner TEXT NOT NULL, project_id TEXT NOT NULL, device_binding_id TEXT NOT NULL,
      folder_grant_id TEXT NOT NULL, PRIMARY KEY (owner, project_id),
      FOREIGN KEY (owner, project_id) REFERENCES projects(owner, id) ON DELETE CASCADE
    ) STRICT;
    PRAGMA user_version = 3;
  `);
}

// The local picker is the intended caller for writes. This is not an MCP tool or an Execute grant.
export function projectWorkspaceBindings(
  db: DatabaseSync,
  tx: <T>(fn: () => T) => T,
) {
  const ownsProject = db.prepare(
    `SELECT 1 FROM projects p WHERE p.owner=? AND p.id=?
     AND NOT EXISTS (SELECT 1 FROM project_archive a WHERE a.owner=p.owner AND a.project_id=p.id)`,
  );
  const read =
    db.prepare(`SELECT project_id AS projectId, device_binding_id AS deviceBindingId, folder_grant_id AS folderGrantId
    FROM project_workspaces WHERE owner = ? AND project_id = ?`);
  const save =
    db.prepare(`INSERT INTO project_workspaces (owner,project_id,device_binding_id,folder_grant_id,mode) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (owner, project_id) DO UPDATE SET device_binding_id = excluded.device_binding_id,
      folder_grant_id = excluded.folder_grant_id, mode = excluded.mode`);
  const verify = db.prepare(`SELECT 1 FROM project_workspaces
    WHERE owner=? AND project_id=? AND device_binding_id=? AND folder_grant_id=? AND mode=?`);
  const clear = db.prepare(`DELETE FROM project_workspaces
    WHERE owner = ? AND project_id = ? AND device_binding_id = ? AND folder_grant_id = ?`);
  function get(owner: string, projectId: string) {
    const row = read.get(owner, projectId) as
      | ProjectWorkspaceBinding
      | undefined;
    return (
      row && {
        projectId: row.projectId,
        deviceBindingId: row.deviceBindingId,
        folderGrantId: row.folderGrantId,
      }
    );
  }
  return {
    get,
    bind(
      owner: string,
      binding: ProjectWorkspaceBinding,
      mode: ProjectWorkspaceMode = "plan",
    ): boolean {
      if (mode !== "plan" && mode !== "design" && mode !== "execute")
        return false;
      const { projectId, deviceBindingId, folderGrantId } = binding;
      if (
        ![projectId, deviceBindingId, folderGrantId].every((v) => uuid.test(v))
      )
        return false;
      return tx(() => {
        if (!ownsProject.get(owner, projectId)) return false;
        save.run(owner, projectId, deviceBindingId, folderGrantId, mode);
        return true;
      });
    },
    // An old disconnect or grant revocation must not remove a newer selection.
    unbind(owner: string, binding: ProjectWorkspaceBinding): boolean {
      return (
        clear.run(
          owner,
          binding.projectId,
          binding.deviceBindingId,
          binding.folderGrantId,
        ).changes === 1
      );
    },
    confirmsBinding(
      owner: string,
      binding: ProjectWorkspaceBinding,
      mode: ProjectWorkspaceMode,
    ): boolean {
      return !!verify.get(
        owner,
        binding.projectId,
        binding.deviceBindingId,
        binding.folderGrantId,
        mode,
      );
    },
    canExecute(owner: string, binding: ProjectWorkspaceBinding): boolean {
      if (!ownsProject.get(owner, binding.projectId)) return false;
      return !!db
        .prepare(
          "SELECT 1 FROM project_workspaces WHERE owner=? AND project_id=? AND device_binding_id=? AND folder_grant_id=? AND mode='execute'",
        )
        .get(
          owner,
          binding.projectId,
          binding.deviceBindingId,
          binding.folderGrantId,
        );
    },
    matches(owner: string, request: ProjectWorkspaceBinding): boolean {
      const saved = get(owner, request.projectId);
      return (
        !!saved &&
        saved.deviceBindingId === request.deviceBindingId &&
        saved.folderGrantId === request.folderGrantId
      );
    },
  };
}
