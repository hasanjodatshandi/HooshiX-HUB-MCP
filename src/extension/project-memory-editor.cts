import vscode = require("vscode");
import { randomUUID } from "node:crypto";
import { DeviceRequestError } from "./device-client.cjs";

type Note = { title: string; content: string; revision: number };
type Save = (
  input: { content: string; expectedRevision: number; requestId: string },
  signal: AbortSignal,
) => Promise<number>;

function editorHtml(nonce: string) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'">
<title>Project Memory</title>
<style nonce="${nonce}">
body { max-width: 860px; margin: auto; padding: 22px; color: var(--vscode-editor-foreground); }
h1 { margin-top: 0; overflow-wrap: anywhere; }
textarea { display: block; box-sizing: border-box; width: 100%; min-height: 55vh; resize: vertical; padding: 10px; font: inherit;
  color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
textarea:focus, button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
footer { display: flex; align-items: center; gap: 12px; margin-top: 12px; flex-wrap: wrap; }
button { padding: 6px 12px; border: 0; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:not(:disabled):hover { background: var(--vscode-button-hoverBackground); cursor: pointer; }
button:disabled { opacity: .6; }
</style></head>
<body><h1 id="title" dir="auto">Project Memory</h1>
<label for="body">Note content</label>
<textarea id="body" dir="auto" disabled></textarea>
<footer><button id="save" type="button" disabled>Save to Hub</button><span id="status" role="status"></span></footer>
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const title = document.getElementById("title");
const body = document.getElementById("body");
const button = document.getElementById("save");
const status = document.getElementById("status");
let saved = "", ready = false, busy = false;
function sync() { button.disabled = !ready || busy || body.value === saved; }
function save() {
  if (button.disabled) return;
  busy = true;
  body.readOnly = true;
  status.textContent = "Saving to HooshiX…";
  sync();
  api.postMessage({ type: "save", content: body.value });
}
button.addEventListener("click", save);
body.addEventListener("input", () => { status.textContent = body.value === saved ? "" : "Unsaved changes"; sync(); });
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
});
window.addEventListener("message", ({ data }) => {
  if (data.type === "init" && !ready) {
    title.textContent = data.title;
    body.value = data.content;
    saved = body.value;
    body.disabled = false;
    ready = true;
  } else if (data.type === "saved" || data.type === "error") {
    if (data.type === "saved") saved = body.value;
    status.textContent = data.message;
    busy = false;
    body.readOnly = false;
  }
  sync();
});
api.postMessage({ type: "ready" });
</script></body></html>`;
}

export function createProjectMemoryEditors() {
  const editors = new Map<string, vscode.WebviewPanel>();
  return {
    open(key: string, note: Note, isCurrent: () => boolean, save: Save) {
      const existing = editors.get(key);
      if (existing) {
        existing.reveal();
        return;
      }
      const panel = vscode.window.createWebviewPanel(
        "hooshixProjectMemory",
        note.title,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [],
          retainContextWhenHidden: true,
        },
      );
      editors.set(key, panel);
      const controller = new AbortController();
      let revision = note.revision;
      let savedContent = note.content;
      let pending:
        | { content: string; expectedRevision: number; requestId: string }
        | undefined;
      let saving = false;
      const tell = async (type: "saved" | "error", message: string) => {
        if (!controller.signal.aborted)
          await panel.webview.postMessage({ type, message });
      };
      const messages = panel.webview.onDidReceiveMessage(
        async (message: unknown) => {
          if (
            !message ||
            typeof message !== "object" ||
            !("type" in message) ||
            controller.signal.aborted
          )
            return;
          if (message.type === "ready") {
            if (isCurrent())
              await panel.webview.postMessage({
                type: "init",
                title: note.title,
                content: savedContent,
              });
            return;
          }
          if (
            message.type !== "save" ||
            !("content" in message) ||
            typeof message.content !== "string" ||
            saving
          )
            return;
          if (!isCurrent())
            return tell(
              "error",
              "Not saved. This HooshiX connection changed. Copy your edits before reopening the note.",
            );
          const content = message.content;
          if (
            !content.trim() ||
            content.includes("\0") ||
            Buffer.byteLength(content) > 16_384
          )
            return tell(
              "error",
              "Not saved. Enter non-empty text up to 16 KB.",
            );
          if (content === savedContent) return tell("saved", "Already saved.");
          if (
            !pending ||
            pending.content !== content ||
            pending.expectedRevision !== revision
          )
            pending = {
              content,
              expectedRevision: revision,
              requestId: randomUUID(),
            };
          saving = true;
          try {
            revision = await save(pending, controller.signal);
            savedContent = content;
            pending = undefined;
            await tell("saved", "Saved to HooshiX.");
          } catch (error) {
            const status =
              error instanceof DeviceRequestError ? error.status : 0;
            await tell(
              "error",
              status === 409
                ? "Not saved. The project changed on the Hub. Copy your edits, then reopen the note to compare."
                : status === 401 || status === 404
                  ? "Not saved. The note or connection is no longer available."
                  : "Save not confirmed. Your edits are still here; try again.",
            );
          } finally {
            saving = false;
          }
        },
      );
      panel.onDidDispose(() => {
        controller.abort();
        messages.dispose();
        editors.delete(key);
      });
      panel.webview.html = editorHtml(randomUUID());
    },
    dispose() {
      for (const panel of editors.values()) panel.dispose();
      editors.clear();
    },
  };
}
