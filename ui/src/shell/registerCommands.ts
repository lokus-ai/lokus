/** @part-of ui.shell */
import { flushSync } from "react-dom";

import { closeWindow, isMainWindow, newWindow } from "../bridge/core";
import { aiSettings, saveAiConfig } from "../bridge/ai";
import { identify } from "../bridge/analytics";
import { runCore } from "../bridge/core";
import { accountsAvailable, signOut } from "../bridge/auth";
import { answer, answerAll, ask, attachToChat, chat, compactChat, detach, newChat } from "../features/ai/chat";
import { analyticsCommands } from "../features/analytics/commands";
import { COVERS } from "../features/page-header/Cover";
import { ICONS } from "../features/page-header/PageHeader";
import { type Command, isMac, registerCommands } from "./commands";
import { dismissContextMenu } from "./contextMenu";
import { setPreference } from "./preferences";
import {
  app,
  chooseVault,
  closeGraph,
  closeTab,
  closeTabs,
  duplicateNote,
  moveEntry,
  undoMove,
  canUndoMove,
  reopenTab,
  revealInFinder,
  stepHistory,
  connectSync,
  createNote,
  deleteEntry,
  disconnectSync,
  getEditor,
  CALENDAR_TAB,
  closeCalendar,
  GRAPH_TAB,
  showCalendar,
  notify,
  openCustomers,
  openDailyNote,
  openTasks,
  openLink,
  openNote,
  refreshTree,
  save,
  setVault,
  showGraph,
  stepTab,
} from "./workspace";

/** A command sent from a menu names the folder it was opened in, and is not run in another. */
const here = (a: Record<string, unknown>) => typeof a.root !== "string" || a.root === app.get().vault?.root;

const pick = <T,>(items: T[]) => items[Math.floor(Math.random() * items.length)];

const tabInFront = () => {
  const { view, file, active } = app.get();
  return view === "graph" ? GRAPH_TAB : view === "calendar" ? CALENDAR_TAB : view === "file" ? file : active;
};

/** Editor commands need an open note; say so instead of failing silently. */
function editor(path?: unknown) {
  const { active, view, settings } = app.get();
  const e = view === "note" && !settings && (path === undefined || path === active) ? getEditor() : null;
  if (!e) throw Object.assign(new Error("No note is open"), { code: "no_note" });
  return e;
}

function editorState() {
  const e = editor();
  const sel = e.view.state.selection.main;
  return { text: e.text, anchor: sel.anchor, head: sel.head };
}

const mark = (id: string, title: string, keys: string, syntax: string): Command => ({
  id,
  title,
  keys,
  run(a) {
    editor(a.path).mark(syntax);
    return editorState();
  },
});

const heading = (level: number): Command => ({
  id: level ? `editor.heading${level}` : "editor.paragraph",
  title: level ? `Heading ${level}` : "Normal text",
  run(a) {
    editor(a.path).heading(level);
    return editorState();
  },
});

export function registerAllCommands(): void {
  // Cmd+Z outside anything typed into takes back the move made last; in a note or a box it is theirs.
  window.addEventListener("keydown", (e) => {
    if (!(isMac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "z" || !canUndoMove()) return;
    if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    void undoMove();
  }, true);
  registerCommands([
    { id: "palette.commands", title: "Command palette", keys: "Mod-Shift-p", run: () => flushSync(() => app.set({ palette: "commands" })) },
    { id: "palette.notes", title: "Go to note…", keys: "Mod-o", run: () => flushSync(() => app.set({ palette: "notes" })) },
    { id: "tab.new", title: "New tab: go to a note…", keys: "Mod-t", run: () => flushSync(() => app.set({ palette: "notes" })) },
    { id: "tab.reopen", title: "Reopen the tab closed last", run: () => reopenTab() },
    { id: "tab.closeOthers", title: "Close the other tabs", run: (a) => {
        const path = typeof a.path === "string" ? a.path : tabInFront();
        return path && here(a) ? closeTabs(path, "others") : undefined;
      } },
    { id: "tab.closeRight", title: "Close the tabs to the right", run: (a) => {
        const path = typeof a.path === "string" ? a.path : tabInFront();
        return path && here(a) ? closeTabs(path, "right") : undefined;
      } },
    { id: "history.back", title: "Back", keys: "Mod-[", run: () => stepHistory(-1) },
    { id: "history.forward", title: "Forward", keys: "Mod-]", run: () => stepHistory(1) },
    { id: "theme.light", title: "Theme: light", run: () => setPreference("theme", "light") },
    { id: "theme.dark", title: "Theme: dark", run: () => setPreference("theme", "dark") },
    { id: "theme.system", title: "Theme: match the system", run: () => setPreference("theme", "system") },
    {
      id: "note.find",
      title: "Find in this note…",
      keys: "Mod-f",
      run: () => {
        const { view, settings, active } = app.get();
        if (view !== "note" || settings || !active) return notify("Open a note to find text in it.");
        getEditor()?.find();
      },
    },
    {
      id: "note.move",
      title: "Move note to a folder…",
      run: (a) => {
        const path = typeof a.path === "string" ? a.path : app.get().active;
        if (!path || !here(a)) return;
        // Dropped on a folder it goes there; from a menu the folder is chosen from a list.
        if (typeof a.to === "string") return moveEntry(path, a.to);
        flushSync(() => app.set({ palette: "move", moving: path }));
      },
    },
    { id: "note.undoMove", title: "Undo the last move", run: () => undoMove() },
    { id: "note.duplicate", title: "Duplicate note", run: (a) => {
        const path = typeof a.path === "string" ? a.path : app.get().active;
        return path && here(a) ? duplicateNote(path) : undefined;
      } },
    { id: "note.copyLink", title: "Copy link to note", run: (a) => {
        const path = typeof a.path === "string" ? a.path : app.get().active;
        if (!path || !here(a)) return;
        const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
        return navigator.clipboard.writeText(`[[${name}]]`).then(() => notify("Link copied"));
      } },
    { id: "note.reveal", title: isMac ? "Show in Finder" : "Show in folder", run: (a) => {
        const { view, file, active } = app.get();
        const path = typeof a.path === "string" ? a.path : view === "file" ? file : active;
        return path && here(a) ? revealInFinder(path) : undefined;
      } },
    { id: "note.openBeside", title: "Open note in a new tab", hidden: true, run: async (a) => {
        if (here(a)) await openNote(String(a.path));
      } },
    { id: "search.open", title: "Search in all notes…", keys: "Mod-Shift-f", run: () => flushSync(() => app.set({ palette: "search" })) },
    {
      id: "graph.toggle",
      title: "Show or hide the graph",
      keys: "Mod-g",
      run: () => (app.get().view === "graph" ? closeGraph() : showGraph()),
    },
    { id: "calendar.open", title: "Calendar: open", keys: "Mod-Shift-l", run: () => showCalendar() },
    { id: "tab.next", title: "Next tab", keys: isMac ? "Ctrl-Tab" : "Mod-Tab", run: () => stepTab(1) },
    { id: "tab.previous", title: "Previous tab", keys: isMac ? "Ctrl-Shift-Tab" : "Mod-Shift-Tab", run: () => stepTab(-1) },
    {
      id: "settings.open",
      title: "Settings",
      keys: "Mod-,",
      run: (a) => {
        const current = app.get().settings;
        const settings = typeof a.page === "string" ? a.page : current ? null : "appearance";
        if (settings && !current) dismissContextMenu(true);
        app.set({ settings });
      },
    },
    {
      id: "ai.open",
      title: "Assistant: show or hide",
      keys: "Mod-j",
      run: () => app.set((s) => ({ panel: s.panel?.kind === "ai" ? null : { kind: "ai" } })),
    },
    { id: "ai.new", title: "Assistant: new chat",
      slash: "clear", run: newChat,
    },
    {
      id: "ai.compact",
      title: "Assistant: compact this conversation",
      slash: "compact",
      takes: "what to keep, what to drop",
      run: (a) => {
        app.set({ panel: { kind: "ai" } });
        return compactChat(String(a.note ?? a.text ?? ""));
      },
    },
    {
      id: "ai.context",
      title: "Assistant: what is using the context",
      slash: "context",
      run: () => {
        app.set({ panel: { kind: "ai" } });
        chat.set((s) => ({ detail: !s.detail }));
      }, },
    { id: "teams.open", title: "Team sync…", run: () => app.set({ settings: "team" }) },
    { id: "window.new", title: "New window", keys: "Mod-Shift-n", run: () => newWindow().catch((e) => notify(e instanceof Error ? e.message : String(e))) },
    { id: "onboarding.open", title: "Lokus: run the setup again", run: () => void import("../features/onboarding/onboarding").then((o) => o.onboarding.set({ open: true })) },
    { id: "noticed.open", title: "Assistant: what it noticed", keys: "Mod-Shift-i", run: () => void import("../features/noticed/noticed").then((n) => n.noticed.set({ open: true })) },
    { id: "noticed.check", title: "Assistant: look for things now", run: () => import("../features/noticed/noticed").then((n) => n.check("The user asked you to look now.")) },
    { id: "updates.check", title: "Lokus: check for updates", run: () => void import("../features/updates/updates").then((u) => u.check(true)) },
    { id: "news.open", title: "Lokus: what’s new", run: () => void import("../features/updates/updates").then((u) => u.readNews("all")) },
    {
      id: "vault.examples",
      title: "Add example notes to this vault",
      run: async () => {
        await runCore("vault.seed");
        await refreshTree();
        await openNote("Welcome.md");
      },
    },
    { id: "vault.choose", title: "Open another vault…", run: chooseVault },
    { id: "sidebar.toggle", title: "Show or hide the sidebar", keys: "Mod-\\", run: () => app.set((s) => ({ sidebar: !s.sidebar })) },
    { id: "note.new", title: "New note", keys: "Mod-n", run: () => createNote() },
    { id: "note.daily", title: "Open today's note", keys: "Mod-Shift-d", run: openDailyNote },
    { id: "note.fromTemplate", title: "New note from a template…", run: () => app.set({ palette: "templates" }) },
    { id: "note.headings", title: "Go to a heading…", keys: "Mod-Shift-o", run: () => app.set({ palette: "headings" }) },
    { id: "note.history", title: "Version history: restore an earlier version…", run: () => app.set({ palette: "history" }) },
    { id: "trash.open", title: "Restore from the trash…", run: () => app.set({ palette: "trash" }) },
    {
      id: "note.save",
      title: "Save now",
      keys: "Mod-s",
      run: () => {
        const { active } = app.get();
        return active ? save(active) : undefined;
      },
    },
    {
      id: "note.close",
      title: "Close tab",
      keys: "Mod-w",
      run: (a) => {
        const { active, view, file, tabs } = app.get();
        if (typeof a.path === "string") return !here(a) || !tabs.includes(a.path) ? undefined : a.path === GRAPH_TAB ? closeGraph() : a.path === CALENDAR_TAB ? closeCalendar() : closeTab(a.path);
        if (view === "graph") return closeGraph();
        if (view === "calendar") return closeCalendar();
        if (view === "file" && file) return closeTab(file);
        if (active) return closeTab(active);
        if (!isMainWindow()) closeWindow();
      },
    },
    {
      id: "note.trash",
      title: "Move note to trash",
      run: (a) => {
        const path = typeof a.path === "string" ? a.path : app.get().active;
        return path && here(a) ? deleteEntry(path) : undefined;
      },
    },
    mark("editor.toggleBold", "Bold", "Mod-b", "**"),
    mark("editor.toggleItalic", "Italic", "Mod-i", "*"),
    mark("editor.toggleCode", "Inline code", "Mod-e", "`"),
    mark("editor.toggleStrikethrough", "Strikethrough", "Mod-Shift-x", "~~"),
    mark("editor.toggleHighlight", "Highlight", "Mod-Shift-h", "=="),
    {
      id: "editor.insertLink",
      title: "Insert link",
      keys: "Mod-k",
      run(a) {
        editor(a.path).link();
        return editorState();
      },
    },
    heading(1),
    heading(2),
    heading(3),
    heading(0),
    { id: "page.addIcon", title: "Page: add or change icon", run: () => editor().setProperty("icon", pick(ICONS)) },
    { id: "page.addCover", title: "Page: add or change cover", run: () => editor().setProperty("cover", pick(COVERS)) },
    { id: "page.removeCover", title: "Page: remove cover", run: () => editor().setProperty("cover", null) },
    { id: "database.table", title: "Database: show this folder as a table", run: () => editor().setProperty("view", "table") },
    {
      id: "database.board",
      title: "Database: show this folder as a board",
      run() {
        const e = editor();
        e.setProperty("view", "board");
        if (!e.properties().group) e.setProperty("group", "status");
      },
    },
    { id: "database.off", title: "Database: hide the view", run: () => editor().setProperty("view", null) },
    { id: "customers.open", title: "Customers: open the list", keys: "Mod-Shift-c", run: () => openCustomers() },
    { id: "tasks.open", title: "Tasks: open the board", keys: "Mod-Shift-t", run: () => openTasks() },
    { id: "profile.open", title: "Your profile: name and picture", run: () => app.set({ settings: "profile" }) },
    { id: "customers.mark", title: "Customers: make this note a customer", run: () => editor().setProperty("type", "customer") },
    ...analyticsCommands(notify),
    ...(accountsAvailable
      ? [
          { id: "account.signIn", title: "Sign in…", run: () => app.set({ accountDialog: true }) },
          {
            id: "account.signOut",
            title: "Sign out",
            run: async () => {
              await signOut();
              identify(null);
              app.set({ account: null });
            },
          },
        ]
      : []),

    // For scripts and `lokus app <id>`: drive the live app like a user would.
    { id: "ai.ask", title: "Ask the assistant", hidden: true, run: async (a) => {
        app.set({ panel: { kind: "ai" } });
        await ask(String(a.text ?? ""));
        return chat.get().items;
      } },
    { id: "ai.answer", title: "Allow or decline a change", hidden: true, run: (a) => {
        const waiting = chat.get().items.find((i) => i.kind === "tool" && i.status === "asking");
        if (waiting?.kind === "tool") {
          if (a.all === true) answerAll(waiting.id);
          else answer(waiting.id, a.allow !== false);
        }
        return Boolean(waiting);
      } },
    { id: "ai.configure", title: "Change assistant settings", hidden: true, run: async (a) => {
        const { config } = await aiSettings();
        await saveAiConfig({ ...config, ...a });
        return (await aiSettings()).config;
      } },
    { id: "ai.settings", title: "Assistant settings", hidden: true, run: () => aiSettings() },
    { id: "ai.state", title: "Assistant conversation", hidden: true, run: () => chat.get() },
    { id: "sync.connect", title: "Connect sync", hidden: true, run: (a) => connectSync(String(a.server), String(a.workspace), a.token ? String(a.token) : null) },
    { id: "sync.disconnect", title: "Disconnect sync", hidden: true, run: () => disconnectSync() },
    {
      id: "ai.attach",
      title: "Assistant: ask about the open note or file",
      run: (a) => {
        const { view, file, active } = app.get();
        const path = typeof a.path === "string" ? a.path : view === "file" ? file : active;
        if (path && here(a)) attachToChat(path);
      },
    },
    { id: "note.followBeside", title: "Follow link in a new tab", hidden: true, run: async (a) => {
        if (here(a)) await openLink(String(a.target), true);
      } },
    { id: "ai.detach", title: "Assistant: take a file off the message", hidden: true, run: (a) => detach(String(a.path)) },
    { id: "clipboard.copy", title: "Copy text", hidden: true, run: (a) => navigator.clipboard.writeText(String(a.text ?? "")).then(() => notify("Copied")) },
    { id: "editor.insert", title: "Insert text into the note", hidden: true, run(a) {
        editor().insert(String(a.text ?? ""));
        return editorState();
      } },
    { id: "note.open", title: "Open note", hidden: true, run: async (a) => {
        if (!here(a)) return { active: app.get().active };
        await openNote(String(a.path));
        return { active: app.get().active };
      } },
    { id: "note.follow", title: "Follow a link", hidden: true, run: async (a) => {
        if (here(a)) await openLink(String(a.target));
        return { active: app.get().active, ...(getEditor() && app.get().view === "note" && app.get().active ? editorState() : {}) };
      } },
    { id: "editor.pasteFile", title: "Paste a file into the note", hidden: true, run: async (a) => {
        const bytes = Uint8Array.from(atob(String(a.base64 ?? "")), (c) => c.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], String(a.name ?? "image.png"), { type: String(a.type ?? "image/png") }));
        editor().view.contentDOM.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
        await new Promise((r) => window.setTimeout(r, 600));
        return editorState();
      } },
    { id: "editor.headings", title: "Headings of the open note", hidden: true, run: () => editor().headings() },
    { id: "vault.use", title: "Open vault by path", hidden: true, run: (a) => setVault(String(a.path)) },
    { id: "editor.type", title: "Type text", hidden: true, run(a) {
        editor().type(String(a.text ?? ""));
        return editorState();
      } },
    { id: "editor.select", title: "Set selection", hidden: true, run(a) {
        const anchor = Number(a.anchor ?? 0);
        editor().select(anchor, a.head === undefined ? anchor : Number(a.head));
        return editorState();
      } },
    { id: "editor.delete", title: "Delete the selection", hidden: true, run() {
        const e = editor();
        e.view.dispatch(e.view.state.replaceSelection(""));
        return editorState();
      } },
    { id: "editor.setText", title: "Replace all text", hidden: true, run(a) {
        const e = editor();
        e.view.dispatch({ changes: { from: 0, to: e.view.state.doc.length, insert: String(a.text ?? "") } });
        return editorState();
      } },
    { id: "editor.state", title: "Text and selection", hidden: true, run: editorState },
    { id: "editor.rendered", title: "Lines as shown on screen", hidden: true, run: () => editor().rendered() },
    { id: "app.state", title: "App state", hidden: true, run() {
        const { tree: _tree, ...rest } = app.get();
        return rest;
      } },
  ]);
}
