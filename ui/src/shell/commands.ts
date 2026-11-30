/** @part-of ui.shell */
import { track } from "../bridge/analytics";
import { runCore } from "../bridge/core";

/**
 * Every feature is a named command. The palette, shortcuts, menus, the dev
 * channel (`lokus app <id>`) and later plugins and AI tools all go through
 * `runCommand`. An id that is not registered here is a core command.
 */
export interface Command {
  id: string;
  title: string;
  /** e.g. "Mod-b", "Mod-Shift-p". Mod is Cmd on macOS, Ctrl elsewhere. */
  keys?: string;
  /** Hidden commands exist for scripts and tests, not for people. */
  hidden?: boolean;
  /** The word that runs it from the assistant's chat box ("compact" for /compact), and what may follow it. */
  slash?: string;
  takes?: string;
  run(args: Record<string, unknown>): unknown;
}

const registry = new Map<string, Command>();
const nativeShortcuts = new Map<string, boolean>();

/** Native accelerators own these keystrokes, including before CodeMirror sees them. */
export function ownNativeShortcuts(ids: string[], enabled: string[]): void {
  for (const id of ids) nativeShortcuts.set(id, enabled.includes(id));
}

export function registerCommands(commands: Command[]): void {
  for (const c of commands) registry.set(c.id, c);
}

export function unregisterCommands(ids: string[]): void {
  for (const id of ids) registry.delete(id);
}

export function listCommands(): Command[] {
  return [...registry.values()];
}

export async function runCommand(id: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const command = registry.get(id);
  if (!command) return runCore(id, args);
  if (!command.hidden) track("command_run", { id });
  return command.run(args);
}

export const isMac = navigator.platform.toLowerCase().includes("mac");

function chord(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (isMac ? e.metaKey : e.ctrlKey) parts.push("Mod");
  // On a Mac, Control is its own key; elsewhere it is the main modifier above.
  if (isMac && e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(e.key.length === 1 ? e.key.toLowerCase() : e.key);
  return parts.join("-");
}

export function formatKeys(keys: string): string {
  return keys
    .split("-")
    .map((k) => (isMac ? (k === "Mod" ? "⌘" : k === "Ctrl" ? "⌃" : k === "Shift" ? "⇧" : k === "Alt" ? "⌥" : k.toUpperCase()) : k === "Mod" ? "Ctrl" : k.length > 1 ? k : k.toUpperCase()))
    .join(isMac ? "" : "+");
}

const OPENS_A_BOX = new Set(["palette.commands", "palette.notes", "search.open", "note.headings", "note.find", "tab.new"]);

/** App-wide shortcuts. Editor shortcuts live in the editor's own keymap. */
export function installShortcuts(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const pressed = chord(e);
    // A box that names a chord as its own (the find bar's Cmd+G) keeps it while the keyboard is in it.
    const kept = e.target instanceof Element ? e.target.closest("[data-keys]")?.getAttribute("data-keys") : null;
    if (kept?.split(" ").includes(pressed)) return;
    // A bar that is open and on screen keeps its keys wherever the keyboard is (find: next and previous).
    for (const bar of document.querySelectorAll<HTMLElement>("[data-keys-open]")) {
      if (bar.offsetParent && bar.dataset.keysOpen?.split(" ").includes(pressed)) return;
    }
    for (const c of registry.values()) {
      if (c.keys === pressed && nativeShortcuts.has(c.id)) {
        // WKWebView forwards unhandled keys to the menu. Cancelling default also cancels
        // that native accelerator; only disabled commands must be swallowed completely.
        const enabled = nativeShortcuts.get(c.id);
        if (!enabled) e.preventDefault();
        // WebKit consumes Control-Tab for focus navigation before the native menu sees it.
        // Handle that chord here and cancel the native default, still running only once.
        // A box that opens for typing opens here too, within the keystroke: sent round by the
        // menu it opened a moment later, and the keys typed meanwhile went into the note.
        else if ((isMac && (c.id === "tab.next" || c.id === "tab.previous")) || OPENS_A_BOX.has(c.id)) {
          e.preventDefault();
          void runCommand(c.id);
        }
        e.stopImmediatePropagation();
        return;
      }
      if (c.keys === pressed && !c.id.startsWith("editor.")) {
        e.preventDefault();
        void runCommand(c.id);
        return;
      }
    }
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
