import vscode = require("vscode");

const labels = {
  disconnected: ["Disconnected", "circle-slash"],
  checking: ["Checking connection…", "sync~spin"],
  connecting: ["Waiting for browser approval…", "sync~spin"],
  connected: ["Connected", "pass"],
  retrying: ["Connection interrupted. Retrying…", "warning"],
} as const;
export type ConnectionState = keyof typeof labels;

function treeItem(label: string, icon: string, command?: string) {
  const item = new vscode.TreeItem(label);
  item.iconPath = new vscode.ThemeIcon(icon);
  if (command) item.command = { command, title: label };
  return item;
}

// Render the sidebar without owning the hub connection or device token.
export function createConnectionView(getState: () => ConnectionState) {
  const tree = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  const registration = vscode.window.registerTreeDataProvider<vscode.TreeItem>(
    "hooshixSidebar.mainView",
    {
      onDidChangeTreeData: tree.event,
      getTreeItem(item) {
        return item;
      },
      getChildren() {
        const [label, icon] = labels[getState()];
        return [
          treeItem("Status: " + label, icon),
          treeItem("Connect HooshiX", "plug", "hooshixHub.connect"),
          treeItem(
            "Disconnect HooshiX",
            "debug-disconnect",
            "hooshixHub.disconnect",
          ),
        ];
      },
    },
  );
  return {
    refresh: () => tree.fire(undefined),
    dispose() {
      registration.dispose();
      tree.dispose();
    },
  };
}
