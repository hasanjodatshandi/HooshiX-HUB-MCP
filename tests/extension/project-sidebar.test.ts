import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import test from "node:test";

type Row = {
  label: string;
  description?: string;
  collapsibleState: number;
  command: { command: string; arguments: unknown[] };
};
type Provider = { getChildren(row?: Row): Promise<Row[]> };
type Command = (...args: unknown[]) => unknown;

test("sidebar loads the selected project's memories without showing stale results", async () => {
  const commands = new Map<string, Command>();
  const shown: unknown[] = [];
  const writes: {
    expectedRevision: number;
    requestId: string;
    content: string;
  }[] = [];
  let receive: (message: unknown) => Promise<void>;
  let onDispose: () => void;
  let instances = 0;
  let provider: Provider | undefined;
  let expand: (event: { element: Row }) => void;
  const refreshEvents: (Row | undefined)[] = [];
  class Item {
    readonly label: string;
    constructor(label: string) {
      this.label = label;
    }
  }
  const api = {
    EventEmitter: class {
      event = () => {};
      fire(item?: Row) {
        refreshEvents.push(item);
      }
      dispose() {}
    },
    ThemeIcon: class {},
    TreeItem: Item,
    TreeItemCollapsibleState: { Collapsed: 1, Expanded: 2 },
    commands: {
      registerCommand(name: string, handler: Command) {
        commands.set(name, handler);
        return { dispose() {} };
      },
    },
    ViewColumn: { Active: -1 },
    window: {
      createTreeView(
        _id: string,
        { treeDataProvider }: { treeDataProvider: Provider },
      ) {
        provider = treeDataProvider;
        return {
          onDidExpandElement(handler: typeof expand) {
            expand = handler;
            return { dispose() {} };
          },
          dispose() {},
        };
      },
      createWebviewPanel() {
        instances++;
        return {
          webview: {
            onDidReceiveMessage(handler: typeof receive) {
              receive = handler;
              return { dispose() {} };
            },
            async postMessage(message: unknown) {
              shown.push(message);
              return true;
            },
          },
          reveal() {},
          onDidDispose(handler: () => void) {
            onDispose = handler;
          },
          dispose() {
            onDispose();
          },
        };
      },
    },
  };
  const loader = Module as unknown as {
    _load: (id: string, ...args: unknown[]) => unknown;
  };
  const original = loader._load;
  const require = createRequire(import.meta.url);
  loader._load = (id, ...args) =>
    id === "vscode" ? api : original.call(Module, id, ...args);
  let factory: typeof import("../../out/extension/connection-view.cjs").createConnectionView;
  try {
    factory =
      require("../../out/extension/connection-view.cjs").createConnectionView;
  } finally {
    loader._load = original;
  }

  let state: "connected" | "disconnected" = "connected";
  let token: string | undefined = "paired";
  let resolveFirst!: (page: {
    memories: { id: string; title: string }[];
    nextCursor: null;
  }) => void;
  const delayed = new Promise<{
    memories: { id: string; title: string }[];
    nextCursor: null;
  }>((resolve) => {
    resolveFirst = resolve;
  });
  const a = { name: "پروژه یک", id: "11111111-1111-4111-8111-111111111111" };
  const b = { name: "پروژه دو", id: "22222222-2222-4222-8222-222222222222" };
  const note = {
    id: "33333333-3333-4333-8333-333333333333",
    title: "Current note",
  };
  let hubProjects: (typeof a)[] = [];
  const view = factory(
    () => state,
    () => token,
    {
      async listFolderProjects(
        _token: string,
        _cursor?: string,
        _signal?: AbortSignal,
        scope?: "device",
      ) {
        assert.equal(scope, "device");
        return { projects: hubProjects, nextCursor: null };
      },
      async listProjectMemories(_token, id) {
        return id === a.id ? delayed : { memories: [note], nextCursor: null };
      },
      async getProjectMemory(_token, projectId, noteId) {
        assert.equal(projectId, b.id);
        assert.equal(noteId, note.id);
        return { ...note, content: "Stored text", revision: 4 };
      },
      async updateProjectMemory(key, input) {
        assert.equal(key, "paired");
        assert.equal(input.projectId, b.id);
        assert.equal(input.memoryId, note.id);
        writes.push(input);
        if (writes.length === 1) throw new Error("Uncertain reply");
        return input.expectedRevision + 1;
      },
    },
  );
  const get = (row?: Row) => provider!.getChildren(row);
  const activate = (row: Row) =>
    commands.get(row.command.command)!(...(row.command.arguments ?? []));
  try {
    const [, , , projects, memories] = await get();
    assert.ok(projects && memories);
    assert.equal(projects.collapsibleState, 1);
    assert.equal(memories.collapsibleState, 2);
    assert.match((await get(memories))[0]!.label, /Select a project/);
    const empty = await get(projects);
    assert.deepEqual(
      empty.map((row) => row.label),
      ["No projects on this device.", "Refresh Projects"],
    );
    hubProjects = [a, b];
    expand!({ element: projects });
    assert.equal(refreshEvents.at(-1), projects);
    const [first, second, refreshRow] = await get(projects);
    assert.equal(refreshRow?.label, "Refresh Projects");
    activate(refreshRow!);
    assert.equal(refreshEvents.at(-1), undefined);
    assert.ok(first && second);
    assert.equal(first.label, a.name);
    assert.equal(first.description, "\u00a0\u00a0\u2066" + a.id + "\u2069");
    activate(first);
    const pending = get(memories);
    activate(second);
    const list = await get(memories);
    assert.equal(memories.description, b.name);
    assert.deepEqual(
      list.map(({ label }) => label),
      [note.title],
    );
    resolveFirst({
      memories: [{ ...note, title: "Outdated" }],
      nextCursor: null,
    });
    assert.deepEqual(await pending, []);
    await activate(list[0]!);
    await activate(list[0]!);
    assert.equal(instances, 1);
    await receive!({ type: "ready" });
    assert.deepEqual(shown.at(-1), {
      type: "init",
      title: note.title,
      content: "Stored text",
    });
    await receive!({ type: "save", content: "" });
    assert.equal(writes.length, 0);
    activate(first);
    await receive!({ type: "save", content: "Edited" });
    assert.match(JSON.stringify(shown.at(-1)), /Save not confirmed/);
    await receive!({ type: "save", content: "Edited" });
    assert.deepEqual(writes[0], writes[1]);
    assert.equal(writes[1]?.expectedRevision, 4);
    assert.deepEqual(shown.at(-1), {
      type: "saved",
      message: "Saved to HooshiX.",
    });
    await receive!({ type: "save", content: "Newer edit" });
    assert.equal(writes[2]?.expectedRevision, 5);
    token = undefined;
    state = "disconnected";
    view.refresh();
    assert.equal(memories.description, undefined);
    assert.match((await get(memories))[0]!.label, /Connect HooshiX/);
    await activate(list[0]!);
    await receive!({ type: "save", content: "After disconnect" });
    assert.match(JSON.stringify(shown.at(-1)), /connection changed/);
    assert.equal(writes.length, 3);
    assert.equal(instances, 1);
  } finally {
    view.dispose();
  }
});
