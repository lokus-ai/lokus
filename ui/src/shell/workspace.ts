/** @part-of ui.shell */
import type { EditorState } from "@codemirror/state";

import { identify, track, trackSync, reportError } from "../bridge/analytics";
import { accessToken, type Account, currentAccount, keptAccount, onAccessToken, signedIn } from "../bridge/auth";
import {
  CoreError,
  currentVault,
  type Entry,
  forgetVault,
  listVaults,
  type InstalledPlugin,
  type Eol,
  type Note,
  onIndexReady,
  onVaultChanged,
  onVaultClosed,
  onVaultOpened,
  openVault,
  pickFolder,
  runCore,
  setWindowRoot,
  vaultFileUrl,
  type VaultInfo,
  revealFile,
} from "../bridge/core";
import { openWeb } from "../bridge/updates";
import { forgetTeam, HOME, keepTeam, moveTeams, relay, syncRename, onSyncEvent, syncConnect, syncDisconnect, syncToken, type Team, teamOf } from "../bridge/sync";
import { Editor, previewMarkdown } from "../editor/editor";
import { closeShared, flushShared, openShared, type Peer, peersOf, setIdentity, type Shared, startCollab } from "./collab";
import { createStore } from "./store";
import { preferences } from "./preferences";

export interface SyncState {
  /** `outsider`: the folder is a team's, and the account signed in is not in that team. */
  status: "off" | "connecting" | "online" | "offline" | "refused" | "signin" | "outsider";
  server?: string;
  workspace?: string;
  role?: "owner" | "editor" | "viewer";
  /** Who this device is signed in as on the relay. */
  user?: string;
  reason?: string;
}

/** Everything the screens render from. Notes themselves live in the editor. */
export interface AppState {
  ready: boolean;
  vault: VaultInfo | null;
  tree: Entry[];
  tabs: string[];
  active: string | null;
  dirty: Record<string, boolean>;
  saves: Record<string, "unsaved" | "saving" | "saved" | "failed">;
  /** Frontmatter of the active note (icon, cover, …). */
  properties: Record<string, string>;
  /** A note that changed on disk while it had unsaved edits here. */
  conflict: string | null;
  palette: "commands" | "notes" | "search" | "headings" | "templates" | "trash" | "history" | "move" | null;
  /** The note or file "Move to…" is choosing a folder for. */
  moving: string | null;
  /** What the main area shows. */
  /** Which tab is showing: a note, or the graph (which sits in `tabs` as `GRAPH_TAB`). */
  view: "note" | "graph" | "calendar" | "file";
  /** The file showing when `view` is "file": a picture, a PDF, a CSV. It sits in `tabs` by its path. */
  file: string | null;
  /** The settings dialog, and which of its pages is showing; null when it is closed. */
  settings: string | null;
  /** What the panel on the right shows, if it is open. */
  panel: { kind: "ai" } | { kind: "plugin"; plugin: string; view: string; title: string; page: string } | null;
  plugins: InstalledPlugin[];
  /** Goes up whenever files or the index change; panels refetch on it. */
  version: number;
  sidebar: boolean;
  sidebarWidth: number;
  /** Width of the panel on the right. */
  panelWidth: number;
  /** The window is too narrow to keep the sidebar beside the note. */
  narrow: boolean;
  account: Account | null;
  accountDialog: boolean;
  sync: SyncState;
  /** The team the open folder belongs to, as its folder keeps it; read when the folder is opened. */
  team: (Team & { root: string }) | null;
  /** Other people with the active note open. */
  peers: Peer[];
  notice: string | null;
  /** One thing that can be done about the notice, by a named command. */
  noticeAction: { label: string; command: string } | null;
}

/** The graph's place in the tab strip, beside the notes. It is not a file. */
export const GRAPH_TAB = "lokus:graph";
/** The calendar's place in the tab strip. It is not a file either. */
export const CALENDAR_TAB = "lokus:calendar";

export const app = createStore<AppState>({
  ready: false,
  vault: null,
  tree: [],
  tabs: [],
  active: null,
  dirty: {},
  saves: {},
  properties: {},
  conflict: null,
  palette: null,
  moving: null,
  view: "note",
  file: null,
  settings: null,
  panel: null,
  plugins: [],
  version: 0,
  sidebar: true,
  sidebarWidth: Number(localStorage.getItem("lokus.sidebarWidth")) || 248,
  panelWidth: Number(localStorage.getItem("lokus.panelWidth")) || 360,
  narrow: false,
  account: null,
  accountDialog: false,
  sync: { status: "off" },
  team: null,
  peers: [],
  notice: null,
  noticeAction: null,
});

// First listener, so every later one already runs against the folder this window shows.
app.subscribe(() => setWindowRoot(app.get().vault?.root));

interface Session {
  root: string;
  state: EditorState;
  /** Editor text at the last read or save. */
  saved: string;
  eol: Eol;
  hash: string;
  /** Set while the note is edited through its shared document. */
  shared?: Shared;
  saving?: Promise<void>;
  taskChanges?: () => boolean;
}

const SAVE_DELAY = 600;
const sessions = new Map<string, Session>();
const saveTimers = new Map<string, number>();
let editor: Editor | null = null;

export function getEditor(): Editor | null {
  return app.get().active ? editor : null;
}

const toEditor = (text: string) => text.replace(/\r\n?/g, "\n");

export function allFiles(entries: Entry[] = app.get().tree, out: string[] = []): string[] {
  for (const e of entries) {
    if (e.kind === "folder") allFiles(e.children ?? [], out);
    else out.push(e.path);
  }
  return out;
}

/** A path with its `.` and `..` steps taken, or null when it leaves the vault. */
function within(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (!out.pop()) return null;
  }
  return out.join("/");
}

/**
 * Web images load as they are. A vault image is the file beside the note that names it (`from`; the
 * note in front when not said), then the file at that path from the top (unless the path climbs with
 * `../`), then the one file that ends with the path. Two files that could be meant are no answer: a wrong picture is worse than none.
 */
export function resolveImage(src: string, from?: string | null): string | null {
  if (/^(https?:|data:)/i.test(src)) return src;
  const { vault } = app.get();
  const active = from ?? app.get().active;
  if (!vault || /^[a-z]+:/i.test(src)) return null;
  let wanted = src;
  try {
    wanted = decodeURI(src);
  } catch {
    // keep the raw text
  }
  const folder = active?.includes("/") ? active.slice(0, active.lastIndexOf("/") + 1) : "";
  // `../` steps are walked from the note's folder; a path that climbs out of the vault is no file here.
  const beside = within(folder + wanted);
  // A note moved to another folder still says `../` as it did where it was; its picture is then the
  // file of the vault that ends with the rest of the path. Nothing outside the vault is ever looked at.
  const fromTop = within(wanted);
  wanted = fromTop ?? wanted.replace(/^(\.{1,2}\/)+/, "");
  const files = allFiles();
  const lower = wanted.toLowerCase();
  const ending = files.filter((f) => f.toLowerCase().endsWith(`/${lower}`) || f.toLowerCase() === lower);
  const found =
    files.find((f) => f === beside) ??
    (fromTop === null ? undefined : files.find((f) => f === fromTop)) ??
    (ending.length === 1 ? ending[0] : undefined);
  return found ? vaultFileUrl(vault.root, found) : null;
}

const MAX_ATTACHMENT = 25 * 1024 * 1024;

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Save a pasted or dropped file in an `attachments` folder beside the open note. */
export async function saveFile(file: File): Promise<string | null> {
  const { active } = app.get();
  const root = app.get().vault?.root;
  if (!active) return null;
  if (file.size > MAX_ATTACHMENT) {
    notify(`${file.name || "That file"} is larger than 25 MB`);
    return null;
  }
  const folder = active.includes("/") ? active.slice(0, active.lastIndexOf("/") + 1) : "";
  const now = new Date();
  const stamp = `${today().replace(/-/g, "")}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const extension = /\.[a-z0-9]+$/i.exec(file.name)?.[0] ?? `.${file.type.split("/")[1] ?? "bin"}`;
  // A pasted screenshot arrives as "image.png"; give it a name that says when.
  const base = !file.name || /^image\.[a-z]+$/i.test(file.name) ? `Pasted image ${stamp}` : file.name.slice(0, file.name.length - extension.length).replace(/[\\/:*?"<>|#^[\]]/g, "-");
  const taken = new Set(allFiles());
  let name = `${base}${extension}`;
  for (let n = 2; taken.has(`${folder}attachments/${name}`); n++) name = `${base} ${n}${extension}`;
  try {
    await runCore("file.write", { path: `${folder}attachments/${name}`, base64: await toBase64(file) }, root);
    await refreshTree();
    return encodeURI(`attachments/${name}`);
  } catch (e) {
    report(e);
    return null;
  }
}

/** Say something in passing; `action` is one command offered beside it (a move's Undo). */
export function notify(message: string, action: { label: string; command: string } | null = null): void {
  app.set({ notice: message, noticeAction: action });
  // Long enough to read: four seconds (eight beside an action), and longer for more words. A click on it takes it away sooner.
  const shown = Math.max(action ? 8000 : 4000, message.length * 75);
  window.setTimeout(() => app.get().notice === message && app.set({ notice: null, noticeAction: null }), shown);
}

function report(e: unknown): void {
  reportError(e, "shown");
  notify(e instanceof Error ? e.message : String(e));
}

/** The kind of page a path is, for counting which parts of Lokus get used. Never the name. */
function pageKind(path: string): string {
  if (path === "Customers.md") return "customer_list";
  if (path === "Tasks.md") return "task_board";
  if (path === "Assistant.md") return "assistant_notes";
  if (path.startsWith("customers/")) return path.split("/").length > 2 ? "customer_item" : "customer";
  if (path.startsWith("people/")) return "person";
  if (path.startsWith("tasks/")) return "task";
  if (path.startsWith("chats/")) return "shared_chat";
  if (path.startsWith("daily/")) return "daily_note";
  return "note";
}

/** Draw markdown read-only, the way a note looks, whether or not a note is open. */
export function renderMarkdown(parent: HTMLElement, text: string): () => void {
  return previewMarkdown(parent, text, { onOpenLink: (target, newTab) => void openLink(target, newTab), resolveImage });
}

export function attachEditor(parent: HTMLElement): void {
  if (editor) {
    // The page went with its folder (the last workspace was left) and this is a new one: the editor moves onto it.
    if (editor.view.dom.parentElement !== parent) parent.appendChild(editor.view.dom);
    return;
  }
  editor = new Editor(parent, {
    onChange(text) {
      const path = app.get().active;
      const session = path ? sessions.get(path) : undefined;
      if (!path || !session) return;
      if (session.shared) {
        // The sync engine writes the file; nothing to save from here.
        syncProperties();
        return;
      }
      setDirty(path, Boolean(session.saving) || text !== session.saved);
      setSaveState(path, session.saving ? "saving" : text !== session.saved ? "unsaved" : "saved");
      syncProperties();
      if (text !== session.saved) scheduleSave(path);
    },
    onOpenLink: (target, newTab) => void openLink(target, newTab),
    resolveImage,
    loadNote,
    notePaths: () => allNotes(),
    saveFile,
    snippets: () => app.get().plugins.flatMap((p) => (p.enabled ? (p.manifest?.contributes.snippets ?? []) : [])),
    menuContext() {
      const { active: path, vault } = app.get();
      if (!path || !vault) return null;
      return {
        path,
        valid: () => {
          const now = app.get();
          return now.active === path && now.vault?.root === vault.root && now.view === "note" && !now.settings && !now.palette && !now.accountDialog;
        },
        subscribe: app.subscribe,
      };
    },
  });
}

function setDirty(path: string, dirty: boolean): void {
  if (Boolean(app.get().dirty[path]) !== dirty) app.set((s) => ({ dirty: { ...s.dirty, [path]: dirty } }));
}

function setSaveState(path: string, state: AppState["saves"][string]): void {
  if (app.get().saves[path] !== state) app.set((s) => ({ saves: { ...s.saves, [path]: state } }));
}

function syncProperties(): void {
  const next = getEditor()?.properties() ?? {};
  if (JSON.stringify(next) !== JSON.stringify(app.get().properties)) app.set({ properties: next });
}

function textOf(path: string): string | null {
  if (path === app.get().active && editor) return editor.text;
  return sessions.get(path)?.state.doc.toString() ?? null;
}

function scheduleSave(path: string): void {
  window.clearTimeout(saveTimers.get(path));
  saveTimers.set(
    path,
    window.setTimeout(() => void save(path), SAVE_DELAY),
  );
}

/** Write a note if it has changes. `force` overwrites an outside edit. */
export async function save(path: string, force = false): Promise<void> {
  window.clearTimeout(saveTimers.get(path));
  const session = sessions.get(path);
  if (!session) return;
  if (session.shared) {
    await flushShared(session.shared).catch(report);
    return;
  }
  while (session.saving) await session.saving;
  if (sessions.get(path) !== session) return;
  const text = textOf(path);
  if (text === null || (text === session.saved && !force)) return;
  setSaveState(path, "saving");
  session.saving = (async () => { try {
    const written = await runCore<{ hash: string }>("note.write", {
      path,
      text,
      eol: session.eol,
      expected_hash: force ? null : session.hash,
    }, session.root);
    if (sessions.get(path) !== session || app.get().vault?.root !== session.root) return;
    session.hash = written.hash;
    session.saved = text;
    setDirty(path, textOf(path) !== text);
    setSaveState(path, textOf(path) !== text ? "unsaved" : "saved");
    if (app.get().conflict === path) app.set({ conflict: null });
  } catch (e) {
    if (sessions.get(path) !== session || app.get().vault?.root !== session.root) return;
    setSaveState(path, "failed");
    if (e instanceof CoreError && e.code === "conflict") app.set({ conflict: path });
    else report(e);
  } })().finally(() => { session.saving = undefined; });
  await session.saving;
}

export async function saveAll(): Promise<void> {
  await Promise.all([...sessions.keys()].map((p) => save(p)));
}

/** Whether an open note holds text that is not on disk. */
export function unsaved(): boolean {
  return [...sessions.keys()].some(hasUnsaved);
}

export function hasUnsaved(path: string): boolean {
  const session = sessions.get(path);
  return Boolean(session && (session.taskChanges?.() || (session.shared ? session.shared.pending.length : session.saving || textOf(path) !== session.saved)));
}

/** Keep the board mounted while its existing inline writer holds a change. */
export function retainTaskChanges(path: string, root: string, pending: () => boolean): () => void {
  const session = sessions.get(path);
  if (!session || session.root !== root || app.get().vault?.root !== root) return () => {};
  session.taskChanges = pending;
  return () => { if (session.taskChanges === pending) session.taskChanges = undefined; };
}

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 420;
const NARROW = "(max-width: 760px)";

export function setPanelWidth(width: number): void {
  const clamped = Math.round(Math.min(760, Math.max(300, width)));
  localStorage.setItem("lokus.panelWidth", String(clamped));
  app.set({ panelWidth: clamped });
}

export function setSidebarWidth(width: number): void {
  const clamped = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
  localStorage.setItem("lokus.sidebarWidth", String(clamped));
  app.set({ sidebarWidth: clamped });
}

/**
 * The calendar wants the whole window: opening it folds the sidebar and the panel on the right
 * away, and leaving it puts them back as they were. Either can still be opened over it by hand.
 */
function makeRoomForCalendar(): void {
  let before: Pick<AppState, "sidebar" | "panel"> | null = null;
  let was = app.get().view;
  app.subscribe(() => {
    const { view, sidebar, panel, narrow } = app.get();
    if (view === was) return;
    const [entering, leaving] = [view === "calendar", was === "calendar"];
    was = view;
    if (entering) {
      before = { sidebar, panel };
      app.set({ sidebar: false, panel: null });
    } else if (leaving && before) {
      const back = before;
      before = null;
      app.set({ sidebar: narrow ? false : back.sidebar, panel: back.panel });
    }
  });
}

let folded: AppState["panel"] = null;
/**
 * An event opened in the calendar with no room for it beside the panel on the right: the panel
 * folds away while the event is open (`make`), and comes back when it closes or the window is
 * widened enough. Says how wide the folded panel is, 0 when none is folded.
 */
export function makeRoomForEvent(make: boolean): number {
  const { panel, panelWidth } = app.get();
  if (make && panel) (folded = panel), app.set({ panel: null });
  else if (!make && folded) {
    if (app.get().view === "calendar" && !panel) app.set({ panel: folded });
    folded = null;
  }
  return folded ? panelWidth : 0;
}

/** On a narrow window the sidebar closes and opens as an overlay instead. */
function watchWidth(): void {
  const query = window.matchMedia(NARROW);
  const apply = () => app.set({ narrow: query.matches, sidebar: !query.matches });
  query.addEventListener("change", apply);
  apply();
}

/** Move an open note onto its shared document once the note is synced. */
async function share(path: string): Promise<void> {
  const root = app.get().vault?.root;
  const session = sessions.get(path);
  if (!root || !session || session.shared || !editor) return;
  await save(path);
  if (hasUnsaved(path)) return;
  const shared = await openShared(path, root);
  if (!shared || sessions.get(path) !== session || app.get().vault?.root !== root) return;
  session.shared = shared;
  session.state = editor.createSharedState(shared.text, shared.awareness, path);
  session.saved = shared.text.toString();
  if (app.get().active === path) {
    editor.swap(session.state);
    syncProperties();
    syncPeers();
  }
  setDirty(path, false);
}

/** Back to plain files, when sync stops. */
async function unshareAll(): Promise<void> {
  for (const [path, session] of sessions) {
    const shared = session.shared;
    if (!shared || !editor) continue;
    if (shared.saving) await shared.saving.catch(() => {});
    if (shared.pending.length) continue;
    const note = await runCore<Note>("note.read", { path }, session.root).catch(() => null);
    if (!note || sessions.get(path) !== session || app.get().vault?.root !== session.root || session.shared !== shared || shared.pending.length) continue;
    const text = shared.text.toString();
    closeShared(shared);
    session.shared = undefined;
    session.state = editor.createState(text, path);
    session.saved = toEditor(note.text);
    Object.assign(session, { eol: note.eol, hash: note.hash });
    setDirty(path, text !== session.saved);
    setSaveState(path, text !== session.saved ? "failed" : "saved");
    if (app.get().active === path) editor.swap(session.state);
  }
  app.set({ peers: [] });
}

/** Write down (or, with null, forget) the team a folder belongs to, in the folder. */
async function remember(root: string, team: Team | null): Promise<void> {
  if (team) await keepTeam(root, team);
  else await forgetTeam(root);
  if (app.get().vault?.root === root) app.set({ team: team ? { ...team, known: true, root } : null });
}

/** What the relay calls the open folder's team, kept in the folder for when it cannot be asked. */
export async function nameTeam(workspace: string, name: string): Promise<void> {
  const saved = savedSync();
  const root = app.get().vault?.root;
  if (!root || !saved || saved.workspace !== workspace || saved.name === name) return;
  await remember(root, { server: saved.server, workspace, token: saved.token, user: saved.user ?? null, name }).catch(() => {});
}

/** Start syncing this vault with a team workspace. */
/** The sign-in the connection was last given, and how to stop feeding it fresh ones. */
let syncSignIn: string | null = null;
let stopSignIns: (() => void) | null = null;
/** The latest request to connect, so a retry for an older one does nothing. */
let lastAsk = "";
/** The connection, for what is counted about it: when it last came online, and when its first pull came in. */
let episode = { online: 0, pulled: 0 };
/** A connection held when its first pull is in and it stayed up this long after; one that drops sooner is still failing. */
const HELD = 30_000;
/**
 * Count one thing about the connection. Each is counted once per team (see `trackSync`), so a
 * connection that comes up and drops every few seconds says so once. After one that held, what
 * happens next is new and is counted again.
 */
function countSync(event: Parameters<typeof trackSync>[0], props: Record<string, string | number> = {}): void {
  const held = episode.pulled > 0 && Date.now() - episode.pulled >= HELD;
  // A drop ends the stretch being timed, held or not, so the retries after it are not taken for time up.
  if (held || event === "sync_offline" || event === "sync_refused") episode.pulled = 0;
  trackSync(event, app.get().sync.workspace, props, held);
}
/** The workspace being left or deleted from here, so the relay's own word of it is not answered twice. */
let leaving: string | null = null;
/** The team folder with no connection running, because there was no sign-in to give it or the relay turned it away. It is asked again by itself. */
let idle: string | null = null;
/** The folder whose running connection is waiting for a new sign-in. */
let wanting: string | null = null;
const AGAIN = 5_000;

/** A team folder is never left stopped: whatever kept it from connecting is tried again until it connects. */
function later(root: string): void {
  idle = root;
  window.setTimeout(() => void wakeSync(root), AGAIN);
}

/** Connect the open team folder if nothing is doing so. Called when the window is returned to, someone signs in, or a moment has passed. */
export async function wakeSync(root = app.get().vault?.root ?? ""): Promise<void> {
  if (idle !== root || app.get().vault?.root !== root) return;
  idle = null;
  await resumeSync();
}

/**
 * Give the running connection the account's current sign-in. The account library renews one
 * that is about to run out when asked for it, which it does not do by itself in a hidden window.
 * `must`: the relay has turned the old one away, so this is asked until a new one is there.
 */
async function renewSignIn(root: string, must: boolean): Promise<void> {
  const saved = savedSync();
  if (app.get().vault?.root !== root || !saved || (must && wanting !== root)) return;
  if (saved.token !== null) {
    // A token typed for a relay of one's own: only its owner can type another.
    if (must) app.set({ sync: { ...app.get().sync, status: "refused", reason: "the relay did not take the access token" } });
    return;
  }
  const fresh = await accessToken().catch(() => null);
  // Connected meanwhile (someone signed in while this was asking): nothing is wanted any more.
  if (app.get().vault?.root !== root || (must && wanting !== root)) return;
  if (fresh && fresh !== syncSignIn) {
    syncSignIn = fresh;
    return void syncToken(fresh);
  }
  if (!must) return;
  // Signed out for good is the one thing the person has to do something about.
  app.set({ sync: { ...app.get().sync, status: signedIn() ? "offline" : "signin", reason: signedIn() ? "renewing your sign-in" : undefined } });
  window.setTimeout(() => void renewSignIn(root, true), AGAIN);
}

export async function connectSync(server: string, workspace: string, token: string | null, root = app.get().vault?.root ?? ""): Promise<void> {
  if (app.get().vault?.root !== root) return;
  const previous = savedSync();
  const connected = app.get().sync;
  const ownsConnection = () => {
    const current = savedSync();
    const sync = app.get().sync;
    return app.get().vault?.root === root && current?.server === previous?.server && current?.workspace === previous?.workspace &&
      sync.server === connected.server && sync.workspace === connected.workspace;
  };
  const useToken = token ?? (await accessToken().catch(() => null));
  if (!ownsConnection()) return;
  if (!useToken) {
    // A folder of this team stays one with nobody signed in: it says so and connects when someone is.
    if (previous?.workspace === workspace) {
      app.set({ sync: { status: signedIn() ? "offline" : "signin", server, workspace, reason: signedIn() ? "renewing your sign-in" : undefined } });
      later(root);
    }
    return;
  }
  await saveAll();
  if (!ownsConnection()) return;
  const reconnecting = previous?.server === server && previous.workspace === workspace && connected.server === server && connected.workspace === workspace;
  if (unsaved() && !reconnecting) return notify("Changes could not be saved. Retry before changing the sync connection.");
  // An account token is fetched fresh each time; only a token typed by hand is remembered.
  try {
    await remember(root, { server, workspace, token, user: previous?.user ?? null, name: previous?.workspace === workspace ? (previous.name ?? null) : null });
  } catch (e) {
    return notify(String((e as Error)?.message ?? e));
  }
  idle = wanting = null;
  // Asked again every few seconds while the wrong account is signed in: it goes on saying whose folder this is.
  const outside = connected.status === "outsider" && connected.workspace === workspace;
  app.set({ sync: { status: outside ? "outsider" : "connecting", server, workspace } });
  syncSignIn = useToken;
  stopSignIns?.();
  stopSignIns = null;
  // An account sign-in lasts about an hour. Each new one is handed to the connection as it arrives.
  // Not waited for: the connection must be asked for whatever the account service is doing.
  if (token === null) {
    void onAccessToken((fresh) => {
      if (fresh === syncSignIn) return;
      syncSignIn = fresh;
      void syncToken(fresh);
    }).then(
      (stop) => (stopSignIns = stop),
      () => {},
    );
  }
  // Asked for but never answered: say so and try again, where it used to say "Connecting" for good.
  const asking = `${server}|${workspace}|${Date.now()}`;
  lastAsk = asking;
  window.setTimeout(() => {
    if (lastAsk !== asking || !["connecting", "outsider"].includes(app.get().sync.status)) return;
    reportError(new Error("sync stayed at connecting for 30 seconds"), "sync");
    void connectSync(server, workspace, token, root);
  }, 30_000);
  await syncConnect(server, workspace, useToken, root).catch((e) => {
    // Refused because another folder was opened meanwhile: that folder is not the one to say so.
    if (lastAsk !== asking || app.get().vault?.root !== root) return;
    countSync("sync_refused", { reason: String(e?.message ?? e) });
    // Could not be started just now. The folder is still its team's, so it is tried again.
    app.set({ sync: { ...app.get().sync, status: "offline", reason: String(e?.message ?? e) } });
    later(root);
  });
}

/** Stop the connection for now. The folder stays its team's and connects again when it is next opened. */
export async function disconnectSync(): Promise<void> {
  await saveAll();
  if (unsaved()) return notify("Changes could not be saved. Retry before disconnecting.");
  stopSignIns?.();
  stopSignIns = null;
  await syncDisconnect();
  await unshareAll();
  app.set({ sync: { status: "off" } });
}

/**
 * The relay's own list says this person is no longer in a folder's team (an owner removed them,
 * or the team was deleted): the folder stops being the team's. It stays on screen and on the
 * workspace list, with its notes; the app does not pick another folder for anyone.
 */
export async function teamGone(root: string, said: string): Promise<void> {
  // What is still being typed is put on disk first: after this the notes are plain files again.
  if (app.get().vault?.root === root) await saveAll().catch(() => {});
  await remember(root, null);
  if (app.get().vault?.root === root) {
    stopSignIns?.();
    stopSignIns = null;
    idle = wanting = null;
    await syncDisconnect();
    await unshareAll();
    app.set({ sync: { status: "off" } });
  }
  notify(said);
}

/**
 * The person left the open folder's team, or deleted it, from here: stop syncing, take the
 * folder off the workspace list and show another workspace, or the start page when there is
 * none. The folder and its notes stay on disk.
 */
async function dropWorkspace(root: string, said: string): Promise<void> {
  if (!savedSync()) return;
  await saveAll();
  if (unsaved()) return notify("Changes could not be saved. Retry before leaving this workspace.");
  // A reply still being written is put in its conversation while the folder is still open.
  try {
    await flushChat?.();
  } catch {
    return notify("The conversation could not be saved. Retry before leaving this workspace.");
  }
  await remember(root, null);
  stopSignIns?.();
  stopSignIns = null;
  await syncDisconnect();
  await unshareAll();
  app.set({ sync: { status: "off" }, settings: null });
  const next = (await listVaults()).find((v) => v.root !== root);
  if (next) await setVault(next.root).catch(report);
  // Still on it: there was no other workspace, or the other could not be opened.
  await forgetVault(root);
  putAway(root);
  notify(said);
}

/** The folder on screen was closed for good, here or in another window: show the start page. */
function putAway(root: string): void {
  if (app.get().vault?.root !== root) return;
  for (const session of sessions.values()) if (session.shared) closeShared(session.shared);
  sessions.clear();
  app.set({ vault: null, palette: null, moving: null, tree: [], tabs: [], view: "note", active: null, dirty: {}, saves: {}, properties: {}, conflict: null, peers: [], settings: null, sync: { status: "off" } });
}

/** Leave or delete the open team workspace: `ask` tells the relay, and when it agrees the workspace goes from this device. */
export async function leaveWorkspace(ask: () => Promise<boolean>, said: (name: string) => string): Promise<void> {
  const vault = app.get().vault;
  if (!vault) return;
  leaving = vault.root;
  try {
    if (await ask()) await dropWorkspace(vault.root, said(vault.name));
  } finally {
    leaving = null;
  }
}

function watchSync(): void {
  startCollab(syncPeers, (shared) => {
    for (const [path, session] of sessions) {
      if (session.shared !== shared) continue;
      setDirty(path, shared.pending.length > 0);
      setSaveState(path, shared.failed ? "failed" : shared.pending.length ? "saving" : "saved");
      if (!shared.pending.length) session.saved = shared.text.toString();
      if (shared.failed) notify("Changes could not be saved to this device. Retry saving before closing the note.");
    }
  });
  // Teammates see who is signed in on this cursor from the moment of signing in, wherever it happens.
  let named = "You";
  app.subscribe(() => {
    const name = app.get().account?.email ?? "You";
    if (name !== named) setIdentity((named = name));
  });
  onSyncEvent((event) => {
    if (event.root !== app.get().vault?.root) return;
    const { sync } = app.get();
    if (event.event === "online") {
      if (sync.status !== "online") {
        countSync("sync_connected", { role: event.role });
        episode = { online: Date.now(), pulled: 0 };
      }
      if (event.role === "viewer" && sync.role !== "viewer") notify("You can read this workspace. Changes you make stay on this device.");
      idle = wanting = null;
      app.set({ sync: { ...sync, status: "online", role: event.role, user: event.user, reason: undefined } });
      // Who it is connected as is kept with the folder: only that account's list of teams can say it has left.
      const saved = savedSync();
      if (saved && saved.user !== event.user) void remember(event.root, { server: saved.server, workspace: saved.workspace, token: saved.token, user: event.user, name: saved.name ?? null }).catch(report);
    } else if (event.event === "role") {
      notify(event.role === "viewer" ? "An owner made you a viewer here. Changes you make now stay on this device." : `You are now ${event.role === "owner" ? "an owner" : "an editor"} of this workspace.`);
      app.set({ sync: { ...sync, role: event.role } });
    } else if (event.event === "skipped") notify(`Did not write “${event.path}”: another device named a place outside this vault.`);
    else if (event.event === "offline" && sync.status !== "off") {
      countSync("sync_offline", { reason: event.reason });
      app.set({ sync: { ...sync, status: "offline", reason: event.reason } });
    }
    else if (event.event === "renew") void renewSignIn(event.root, false);
    else if (event.event === "signin") {
      wanting = event.root;
      void renewSignIn(event.root, true);
    } else if (event.event === "refused") {
      void (async () => {
        const root = event.root;
        const saved = savedSync();
        // Leaving or deleting from here makes the relay close this connection: that is not a failure.
        if (leaving === root || !saved) return;
        countSync("sync_refused", { reason: event.reason });
        // The relay says this person is not in the team. Its list of their teams is what is believed,
        // asked as the account the folder was connected with; anything short of that (no answer, no
        // sign-in, another account) leaves the folder in its team, to be asked again.
        const token = saved.token ?? (await accessToken().catch(() => null));
        const who = saved.token === null ? ((await currentAccount().catch(() => null))?.id ?? null) : null;
        const mine = token ? await relay<{ id: string }[]>(saved.server, token, "GET", "/v1/workspaces").catch(() => null) : null;
        if (app.get().vault?.root !== root) return;
        // A folder that never recorded who connected it is not taken for this account's: made private
        // here, it would offer Share, and sharing it makes a second team of the same name.
        const same = saved.token !== null || (Boolean(saved.user) && saved.user === who);
        const listed = mine?.some((w) => w.id === saved.workspace);
        if (mine && same && !listed) {
          return teamGone(root, `${app.get().vault?.name ?? "This workspace"} was deleted, or you were removed from it. Its notes stay on this computer.`);
        }
        // Another account than the one this folder was connected with, and it is not in the team:
        // said in those words. Signing in again would change nothing.
        app.set({ sync: { ...app.get().sync, status: mine && !listed ? "outsider" : "offline", reason: event.reason } });
        later(root);
      })();
    } else if (event.event === "pulled") {
      if (!episode.pulled && episode.online) {
        countSync("sync_first_pull", { edits: event.edits, seconds: Math.round((Date.now() - episode.online) / 100) / 10 });
        episode.pulled = Date.now();
      }
      for (const path of sessions.keys()) void share(path);
    }
    else if (event.event === "published" || event.event === "wrote") void share(event.path);
    // Sync moved a file (a teammate renamed it, or another note took its name): its tab goes with it.
    else if (event.event === "renamed") moveOpen(event.from, event.to);
    else if (event.event === "kept_both") {
      moveOpen(event.path, event.moved_to);
      notify(`Kept your copy as “${event.moved_to}”`);
    } else if (event.event === "trashed") closeGone(event.path);
  });
}

/** The team the open folder belongs to; a null token means "use the account's". */
function savedSync(): Team | null {
  const { team, vault } = app.get();
  return team && team.root === vault?.root ? team : null;
}

/** Connect the open folder to its team, if it has one. The folder says which. */
export async function resumeSync(byHand = false): Promise<void> {
  const root = app.get().vault?.root;
  if (!root) return;
  const team = await teamOf(root);
  if (app.get().vault?.root !== root) return;
  app.set({ team: team ? { ...team, root } : null });
  if (!team) return;
  // A folder from someone else can name any relay. The account's sign-in goes by itself only to
  // the relay built in, or to one this computer connected the folder to; another waits for a press.
  if (!byHand && !team.known && team.server.replace(/\/+$/, "") !== HOME) {
    // Its address is left out of what the rest of the app reads, so nothing asks it anything meanwhile.
    return app.set({ sync: { status: "refused", reason: "this folder names a relay this computer has not used; reconnect to use it" } });
  }
  await connectSync(team.server, team.workspace, team.token);
}

export async function boot(): Promise<void> {
  watchWidth();
  watchTrail();
  makeRoomForCalendar();
  watchSync();
  onVaultChanged((paths) => void onDiskChange(paths));
  onIndexReady(() => app.set((s) => ({ version: s.version + 1 })));
  // Every window shows the same folder: when another window opens a different one, follow it.
  onVaultOpened((vault) => {
    if (!switching && app.get().ready && app.get().vault?.root !== vault.root) void enterVault(vault);
  });
  // A window holding a note that could not be saved keeps it on screen, so the words can still be copied out.
  onVaultClosed((root) => {
    if (!unsaved()) putAway(root);
  });
  // Signing in or out in another window is noticed when this one is next looked at.
  const askAccount = () =>
    void currentAccount().then((account) => {
      if ((account?.id ?? null) === (app.get().account?.id ?? null)) return;
      identify(account?.id ?? null);
      app.set({ account });
    }, () => {});
  window.addEventListener("focus", () => {
    void wakeSync();
    askAccount();
  });
  // Who is signed in is read from this computer; the account service is asked after the window is up, not before.
  const [vault, account] = await Promise.all([currentVault(), keptAccount().catch(() => null)]);
  askAccount();
  identify(account?.id ?? null);
  app.set({ vault, account, ready: true });
  applyLayout();
  track("app_opened");
  await moveTeams().catch(report);
  if (vault) {
    await refreshTree();
    await resumeSync();
  }
}

/** Put on screen what the chosen layout says should be there: the sidebar, the assistant. */
export function applyLayout(): void {
  const { layout } = preferences.get();
  if (app.get().narrow) return;
  const { panel } = app.get();
  app.set({ sidebar: layout !== "focused", panel: layout === "everything" ? (panel ?? { kind: "ai" }) : panel?.kind === "ai" && layout === "focused" ? null : panel });
}

/** This window is the one changing folder, so it does not also follow its own change. */
let switching = false;
export const isSwitchingVault = (): boolean => switching;
let flushChat: (() => Promise<void>) | undefined;

/** The assistant drains its existing writer before this window opens another vault. */
export function registerChatFlush(flush: () => Promise<void>): void {
  flushChat = flush;
}

async function enterVault(vault: VaultInfo): Promise<boolean> {
  if (unsaved()) {
    notify("Changes could not be saved. Keep this window open and retry before switching folders.");
    return false;
  }
  for (const session of sessions.values()) if (session.shared) closeShared(session.shared);
  sessions.clear();
  // A box opened for the folder that was on screen (a move, a version, a template) is not left to act on this one.
  app.set({ vault, palette: null, moving: null, tabs: [], view: "note", active: null, dirty: {}, saves: {}, properties: {}, conflict: null, sync: { status: "off" }, peers: [] });
  await refreshTree();
  await resumeSync();
  return true;
}

/** `create` makes and opens a folder that does not exist yet, after this window has saved and flushed. */
export async function setVault(path: string, create?: () => Promise<VaultInfo>): Promise<void> {
  if (switching) return;
  const previous = app.get().vault;
  const connection = savedSync();
  const reconnect = async () => {
    if (!previous || !connection || app.get().vault !== previous) return;
    const current = savedSync();
    if (current?.server !== connection.server || current.workspace !== connection.workspace) {
      throw new Error("The sync connection changed. Open the original team before retrying.");
    }
    await resumeSync();
  };
  if (previous?.root === path) {
    switching = true;
    try {
      const current = await currentVault();
      if (current?.root === path) return;
      await openVault(path, current?.root);
      await reconnect();
    } finally {
      switching = false;
    }
    return;
  }
  await saveAll();
  if (switching || app.get().vault !== previous) return;
  if (unsaved()) return notify("Changes could not be saved. Retry before switching folders.");
  switching = true;
  try {
    await flushChat?.();
    const current = await currentVault();
    const next = create ? await create() : await openVault(path, current?.root === path ? current.root : previous?.root);
    if (await enterVault(next)) {
      track("vault_opened");
    } else if (previous) {
      await openVault(previous.root, next.root);
      await reconnect();
    }
  } finally {
    switching = false;
  }
}

export async function chooseVault(): Promise<void> {
  const path = await pickFolder();
  if (path) await setVault(path).catch(report);
}

export async function refreshTree(vault = app.get().vault): Promise<void> {
  if (!vault || app.get().vault !== vault) return;
  // What the assistant noticed is kept in a folder of its own; it is shown under Noticed, not as files.
  const tree = await runCore<Entry[]>("vault.tree", {}, vault.root);
  if (app.get().vault !== vault) return;
  app.set({ tree: tree.filter((e) => !(e.kind === "folder" && e.path === "noticed")) });
}

export function allNotes(entries: Entry[] = app.get().tree, out: string[] = []): string[] {
  for (const e of entries) {
    if (e.kind === "folder") allNotes(e.children ?? [], out);
    else if (e.kind === "note") out.push(e.path);
  }
  return out;
}

function show(path: string): void {
  const next = sessions.get(path);
  if (!editor || !next) return;
  const { active: previous, view } = app.get();
  if (previous && previous !== path && sessions.get(previous)?.taskChanges?.()) {
    return notify("Finish saving or cancel the failed task change before leaving this board.");
  }
  // The note already on screen keeps what was typed in it. One coming forward shows what a
  // teammate typed while its tab was behind another.
  if (previous !== path) {
    if (next.shared) next.state = editor.caughtUp(next.state, next.shared.text.toString());
    const leaving = editor.swap(next.state);
    const old = previous ? sessions.get(previous) : undefined;
    if (old) old.state = leaving;
  }
  app.set((s) => ({ active: path, view: "note", tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path] }));
  syncProperties();
  syncPeers();
  // A note that finishes opening while a palette is up leaves the keyboard in the palette's box:
  // taken away, the next keys were typed into the note.
  if (!app.get().palette) editor.view.focus();
  // Behind the graph or a file the page was hidden, and a hidden page cannot take the keyboard.
  if (view !== "note") enterNote();
}

function syncPeers(): void {
  const { active } = app.get();
  const next = peersOf(active ? sessions.get(active)?.shared : undefined);
  if (JSON.stringify(next) !== JSON.stringify(app.get().peers)) app.set({ peers: next });
}

/** Whether a path is a note; anything else in a vault is a file to look at, not to edit. */
export const isNotePath = (path: string) => /\.md$/i.test(path);

/** With the graph or a file in front, keys do not go on into the note underneath. */
function leaveNote(): void {
  const page = editor?.view.dom.closest(".page");
  const at = document.activeElement;
  if (at instanceof HTMLElement && page?.contains(at)) at.blur();
  // A click on a button leaves the cursor in the note, and keys follow the cursor.
  const cursor = window.getSelection();
  if (cursor?.anchorNode && page?.contains(cursor.anchorNode)) cursor.removeAllRanges();
}

/** A note back in front takes the keyboard again, once its page is showing. */
function enterNote(): void {
  const note = app.get().active;
  requestAnimationFrame(() => {
    // A note a teammate deleted meanwhile does not hand the keyboard to its neighbour.
    if (app.get().view !== "note" || !note || app.get().active !== note) return;
    // Someone typing in a field elsewhere (a rename, the palette) keeps it.
    const at = document.activeElement;
    if (at instanceof HTMLElement && (at.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName))) return;
    editor?.view.focus();
  });
}

/** Show a file that is not a note (a picture, a PDF, a CSV) in its own tab. */
export function openFile(path: string): void {
  app.set((s) => ({ view: "file", file: path, tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path] }));
  leaveNote();
  track("page_opened", { kind: "file" });
}

/** Bring a tab forward, whatever it holds. */
function go(tab: string): void {
  if (tab === GRAPH_TAB) showGraph();
  else if (isNotePath(tab)) show(tab);
  else openFile(tab);
}

export async function openNote(path: string): Promise<void> {
  const root = app.get().vault?.root;
  if (!root) return;
  if (!isNotePath(path)) return openFile(path);
  const active = app.get().active;
  if (active && active !== path && sessions.get(active)?.taskChanges?.()) {
    return notify("Finish saving or cancel the failed task change before leaving this board.");
  }
  // The editor mounts with the first render after a vault opens.
  for (let i = 0; !editor && i < 50; i++) await new Promise((r) => window.setTimeout(r, 20));
  if (!editor) return;
  try {
    if (!sessions.has(path)) {
      const note = await runCore<Note>("note.read", { path }, root);
      const text = toEditor(note.text);
      const shared = app.get().sync.status === "off" ? null : await openShared(path, root);
      if (app.get().vault?.root !== root) return;
      const state = shared ? editor.createSharedState(shared.text, shared.awareness, path) : editor.createState(text, path);
      sessions.set(path, { root, state, saved: text, eol: note.eol, hash: note.hash, shared: shared ?? undefined });
      track("note_opened");
      track("page_opened", { kind: pageKind(path) });
    }
    show(path);
  } catch (e) {
    report(e);
  }
}

export async function closeTab(path: string): Promise<void> {
  if (!isNotePath(path)) {
    const { tabs, file, view, active } = app.get();
    const rest = tabs.filter((t) => t !== path);
    if (view !== "file" || file !== path) return app.set({ tabs: rest });
    const next = rest[Math.min(tabs.indexOf(path), rest.length - 1)];
    app.set({ tabs: rest, file: null, view: "note" });
    // The note underneath is still loaded; any other tab is brought forward.
    if (next && next !== active) go(next);
    enterNote();
    return;
  }
  await save(path);
  if (hasUnsaved(path)) return notify("Changes could not be saved. Retry before closing this note.");
  const { tabs, active, view, file } = app.get();
  const rest = tabs.filter((t) => t !== path);
  const closing = sessions.get(path)?.shared;
  if (closing) closeShared(closing);
  sessions.delete(path);
  if (active !== path) {
    app.set({ tabs: rest });
    return;
  }
  // Under the graph or a file in front, the tab that takes the note's place is another note.
  const among = view === "note" ? tabs : tabs.filter(isNotePath);
  const from = among.filter((t) => t !== path);
  const next = from[Math.min(among.indexOf(path), from.length - 1)] ?? null;
  app.set({ tabs: rest, active: null, properties: {} });
  if (next) go(next);
  // The graph or a file in front of the note stays in front.
  if (view !== "note") {
    app.set({ view, file });
    leaveNote();
  }
}

/** Close every other tab, or only those to the right of this one. A note that cannot be saved stays. */
export async function closeTabs(keep: string, which: "others" | "right"): Promise<void> {
  const { tabs } = app.get();
  const at = tabs.indexOf(keep);
  if (at < 0) return;
  for (const tab of which === "right" ? tabs.slice(at + 1) : tabs.filter((t) => t !== keep)) {
    if (tab === GRAPH_TAB) closeGraph();
    else if (tab === CALENDAR_TAB) closeCalendar();
    else await closeTab(tab);
  }
}

/** Put a tab where another one is, as dragging it there does. */
export function moveTab(path: string, before: string | null): void {
  app.set((s) => {
    if (!s.tabs.includes(path) || path === before) return {};
    const rest = s.tabs.filter((t) => t !== path);
    const at = before === null ? -1 : rest.indexOf(before);
    rest.splice(at < 0 ? rest.length : at, 0, path);
    return { tabs: rest };
  });
}

/** The tab in front, whatever it holds. */
function front(s: AppState = app.get()): string | null {
  return s.view === "graph" ? GRAPH_TAB : s.view === "calendar" ? CALENDAR_TAB : s.view === "file" ? s.file : s.active;
}

/** Where this window has been, for Back and Forward, and the tabs closed in it, for reopening one. */
const trail = { back: [] as string[], forward: [] as string[], closed: [] as string[], at: null as string | null, stepping: false };
/** The tab that stood after each closed one, so a reopened tab goes back before it. */
const closedBefore = new Map<string, string | null>();

function watchTrail(): void {
  let tabs = app.get().tabs;
  let root = app.get().vault?.root;
  app.subscribe(() => {
    const s = app.get();
    // Another folder: where this window had been, and the tabs closed in it, were the last folder's notes.
    if (s.vault?.root !== root) {
      root = s.vault?.root;
      tabs = s.tabs;
      Object.assign(trail, { back: [], forward: [], closed: [], at: front(s) });
      closedBefore.clear();
      // The move made last was the last folder's too: nothing here to undo, and nothing again on the way back.
      forgetMove();
      return;
    }
    if (s.tabs !== tabs) {
      for (const gone of tabs) {
        if (s.tabs.includes(gone) || !isNotePath(gone)) continue;
        trail.closed.push(gone);
        closedBefore.set(gone, tabs.slice(tabs.indexOf(gone) + 1).find((t) => s.tabs.includes(t)) ?? null);
      }
      trail.closed = trail.closed.filter((p) => !s.tabs.includes(p)).slice(-20);
      tabs = s.tabs;
    }
    const now = front(s);
    if (now === trail.at) return;
    if (trail.at && !trail.stepping) {
      trail.back = [...trail.back, trail.at].slice(-50);
      trail.forward = [];
    }
    trail.at = now;
  });
}

function reach(tab: string): Promise<void> | void {
  if (tab === GRAPH_TAB) return showGraph();
  if (tab === CALENDAR_TAB) return showCalendar();
  return openNote(tab);
}

/** Back to what was in front before (`by` -1), or forward again (1). Notes that are gone are skipped. */
export async function stepHistory(by: 1 | -1): Promise<void> {
  const from = by < 0 ? trail.back : trail.forward;
  const to = by < 0 ? trail.forward : trail.back;
  const files = new Set(allFiles());
  let next = from.pop();
  while (next && next !== GRAPH_TAB && next !== CALENDAR_TAB && !files.has(next)) next = from.pop();
  if (!next) return;
  const here = front();
  trail.stepping = true;
  try {
    await reach(next);
  } finally {
    trail.stepping = false;
  }
  if (here && front() !== here) to.push(here);
}

/** Open the tab closed last again, if its note is still there. */
export async function reopenTab(): Promise<void> {
  const files = new Set(allFiles());
  let last = trail.closed.pop();
  while (last && !files.has(last)) last = trail.closed.pop();
  if (!last) return notify("No closed tab to reopen.");
  await openNote(last);
  // Back where it stood, when the tab that was after it is still open; at the end otherwise.
  const before = closedBefore.get(last);
  closedBefore.delete(last);
  if (before && app.get().tabs.includes(before)) moveTab(last, before);
}

/** Go to the tab after the one showing (or before it), wrapping round at the ends. */
export function stepTab(by: 1 | -1): void {
  const { tabs, active, view } = app.get();
  if (tabs.length < 2) return;
  const at = tabs.indexOf(view === "graph" ? GRAPH_TAB : view === "calendar" ? CALENDAR_TAB : view === "file" ? (app.get().file ?? "") : (active ?? ""));
  const next = tabs[(at + by + tabs.length) % tabs.length];
  if (next === GRAPH_TAB) showGraph();
  else if (next === CALENDAR_TAB) showCalendar();
  else void openNote(next);
}

/** Open the calendar as a tab, or bring its tab forward. */
export function showCalendar(): void {
  app.set((s) => ({ view: "calendar", tabs: s.tabs.includes(CALENDAR_TAB) ? s.tabs : [...s.tabs, CALENDAR_TAB] }));
  leaveNote();
}

/** Close the calendar's tab, as the graph's is closed. */
export function closeCalendar(): void {
  const front = app.get().view === "calendar";
  app.set((s) => ({ view: front ? "note" : s.view, tabs: s.tabs.filter((t) => t !== CALENDAR_TAB) }));
  if (front) enterNote();
}

/** Open the graph as a tab, or bring its tab forward. */
export function showGraph(): void {
  app.set((s) => ({ view: "graph", tabs: s.tabs.includes(GRAPH_TAB) ? s.tabs : [...s.tabs, GRAPH_TAB] }));
  leaveNote();
}

/**
 * Close the graph's tab. In front, the note that was open underneath shows again; closed from
 * behind another tab (its menu), whatever is in front stays in front.
 */
export function closeGraph(): void {
  const front = app.get().view === "graph";
  app.set((s) => ({ view: front ? "note" : s.view, tabs: s.tabs.filter((t) => t !== GRAPH_TAB) }));
  if (front) enterNote();
}

function uniquePath(folder: string, base: string): string {
  const taken = new Set(allNotes().map((p) => p.toLowerCase()));
  const prefix = folder ? `${folder}/` : "";
  for (let n = 0; ; n++) {
    const candidate = `${prefix}${base}${n ? ` ${n + 1}` : ""}.md`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export async function createNote(name?: string): Promise<void> {
  const active = app.get().active;
  const folder = !name && active?.includes("/") ? active.slice(0, active.lastIndexOf("/")) : "";
  const path = name ? `${name.replace(/\.md$/i, "")}.md` : uniquePath(folder, "Untitled");
  const root = app.get().vault?.root;
  try {
    await runCore("note.create", { path, text: "" }, root);
    track("note_created");
    await refreshTree();
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

/** Open the customers list, making its note the first time. */
export async function openCustomers(): Promise<void> {
  const path = "Customers.md";
  const root = app.get().vault?.root;
  try {
    if (!allFiles().includes(path)) {
      await runCore("note.create", { path, text: "---\nview: customers\nsource: customers\n---\n" }, root);
      await refreshTree();
    }
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

/** Open the task board, making its note the first time. */
export async function openTasks(): Promise<void> {
  const path = "Tasks.md";
  const root = app.get().vault?.root;
  try {
    if (!allFiles().includes(path)) {
      await runCore("note.create", { path, text: "---\nview: tasks\n---\n" }, root);
      await refreshTree();
    }
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** Open tabs follow a note or a folder to its new path, with what is still to be saved. */
function moveOpen(from: string, to: string): void {
  const moved = (p: string) => (under(p, from) ? to + p.slice(from.length) : p);
  for (const [path, session] of [...sessions]) {
    if (!under(path, from)) continue;
    sessions.delete(path);
    sessions.set(moved(path), session);
    // What the note draws from its own path (its pictures, a first heading that repeats its name) follows now.
    if (editor) session.state = editor.renamed(path === app.get().active ? editor.view.state : session.state, moved(path));
    if (!saveTimers.has(path)) continue;
    window.clearTimeout(saveTimers.get(path));
    saveTimers.delete(path);
    scheduleSave(moved(path));
  }
  app.set((s) => ({
    tabs: s.tabs.map(moved),
    active: s.active ? moved(s.active) : null,
    file: s.file ? moved(s.file) : null,
    dirty: Object.fromEntries(Object.entries(s.dirty).map(([path, d]) => [moved(path), d])),
    saves: Object.fromEntries(Object.entries(s.saves).map(([path, state]) => [moved(path), state])),
  }));
}

/** A note deleted on another computer leaves the screen, so nobody goes on typing into a note that is gone. */
function closeGone(path: string): void {
  if (!app.get().tabs.includes(path)) return;
  // Keep unsaved words. A deleted shared document refuses retry; saving never resurrects it.
  if (hasUnsaved(path)) return;
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const { active, view } = app.get();
  void closeTab(path).then(() => {
    // Keys still coming for the note that left do not go into the one that came forward.
    if (active === path && view === "note") editor?.view.contentDOM.blur();
    notify(`“${name}” was deleted on another computer. It is in the vault trash`);
  });
}

/** Rename or move a note or a folder; open tabs follow it. */
export async function renameEntry(from: string, to: string, root?: string): Promise<boolean> {
  return from === to || (await rename(from, to, root)) !== false;
}

/**
 * The rename itself. False when nothing moved; else what the core says an undo is to be given,
 * null when it offers none. With `only`, nothing moves unless `from` still has that mark.
 */
async function rename(from: string, to: string, root?: string, only?: string): Promise<string | null | false> {
  const vault = app.get().vault;
  // A name typed for a file of the folder that was open then is not given to one of another.
  if (!vault || (root !== undefined && vault.root !== root)) return false;
  try {
    await saveAll();
    if (app.get().vault !== vault) return false;
    if (unsaved()) {
      notify("Changes could not be saved. Retry before renaming.");
      return false;
    }
    // A shared vault renames through sync, which keeps each note's shared document with it.
    const done =
      (await syncRename(from, to, vault.root, only)) ??
      (await runCore<{ mark: string | null }>("note.rename", { from, to, only }, vault.root));
    if (app.get().vault !== vault) return false;
    forgetMove();
    moveOpen(from, to);
    await refreshTree(vault);
    return app.get().vault === vault && done.mark;
  } catch (e) {
    // The core's own words for a place it will not write to are not the user's.
    if (e instanceof Error && e.message.startsWith("path is outside the vault")) {
      reportError(e, "shown");
      notify(`“${to.slice(to.lastIndexOf("/") + 1).replace(/\.md$/i, "")}” cannot go there: that place is outside this vault or kept for Lokus's own files.`);
    } else if (only && e instanceof CoreError && e.code === "conflict") {
      notify("Not undone: the file is no longer the one that was moved. Nothing was changed.");
    } else report(e);
    return false;
  }
}

/** Move a note or a file into a folder ("" is the top of the vault), keeping its name. */
export async function moveEntry(path: string, folder: string, root?: string): Promise<boolean> {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const to = folder ? `${folder}/${name}` : name;
  if (to === path) return true;
  if (under(folder, path)) return false;
  if (allFiles().some((f) => f.toLowerCase() === to.toLowerCase())) {
    notify(`“${name.replace(/\.md$/i, "")}” is already in ${folder ? `“${folder}”` : "the top of the vault"}.`);
    return false;
  }
  const mark = await rename(path, to, root);
  if (mark === false) return false;
  // Undo is offered only when the core says this move can be undone.
  if (mark) lastMove = { from: path, to, root: app.get().vault?.root ?? "", mark };
  notify(`Moved to ${folder || "the top of the vault"}`, mark ? { label: "Undo", command: "note.undoMove" } : undefined);
  return true;
}

/** The move made last, until it is undone, another file is moved or renamed, or the vault changes. */
let lastMove: { from: string; to: string; root: string; mark: string } | null = null;

/** The last move can no longer be undone: its offer goes from the notice too. */
function forgetMove(): void {
  lastMove = null;
  if (app.get().noticeAction?.command === "note.undoMove") app.set({ notice: null, noticeAction: null });
}

/** What the core tells a file or folder by, apart from its path; null when it is not there. */
async function markOf(path: string, root: string): Promise<string | null> {
  return runCore<{ mark: string }>("note.mark", { path }, root).then((m) => m.mark, () => null);
}

/** What is in front with a thing of its own to take back (the calendar's deleted or moved event): Cmd+Z is its, before a moved note's. */
let undoOwner: (() => boolean) | null = null;
export function ownUndo(has: (() => boolean) | null): void {
  undoOwner = has;
}

export function canUndoMove(): boolean {
  return !undoOwner?.() && lastMove !== null && lastMove.root === app.get().vault?.root;
}

/** Put the thing moved last back where it was. Never over something that has taken its place since. */
export async function undoMove(): Promise<boolean> {
  const move = lastMove;
  const vault = app.get().vault;
  if (!move || !vault || move.root !== vault.root) return false;
  await refreshTree(vault);
  if (app.get().vault !== vault || lastMove !== move) return false;
  const name = move.from.slice(move.from.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const home = move.from.includes("/") ? `in “${move.from.slice(0, move.from.lastIndexOf("/"))}”` : "at the top of the vault";
  const there = (path: string) => {
    const lower = path.toLowerCase();
    return [...allFiles(), ...allFolders()].some((f) => f.toLowerCase() === lower);
  };
  if (!there(move.to)) {
    lastMove = null;
    notify(`“${name}” is no longer where it was moved to, so the move was not undone.`);
    return false;
  }
  if (there(move.from)) {
    notify(`Not undone: there is now another “${name}” ${home}. Nothing was changed.`);
    return false;
  }
  // The same path is not the same file. Whether it is the one that was moved is the core's to
  // say, here for the words and again inside the rename itself.
  if ((await markOf(move.to, move.root)) !== move.mark) {
    if (lastMove === move) lastMove = null;
    notify(`Not undone: “${name}” is no longer the one that was moved; it was replaced, or written by another program. Nothing was changed.`);
    return false;
  }
  const back = (await rename(move.to, move.from, move.root, move.mark)) !== false;
  if (back) notify(`Moved back ${home.replace(/^(in|at) /, "to ")}`);
  return back;
}

/** Every folder of the vault, for choosing where a note goes. */
export function allFolders(entries: Entry[] = app.get().tree, out: string[] = []): string[] {
  for (const e of entries) {
    if (e.kind !== "folder") continue;
    out.push(e.path);
    allFolders(e.children ?? [], out);
  }
  return out;
}

/** A copy of a note beside it, with the same bytes, opened in its own tab. */
export async function duplicateNote(path: string): Promise<void> {
  const root = app.get().vault?.root;
  if (!root || !isNotePath(path)) return;
  try {
    await save(path);
    const note = await runCore<Note>("note.read", { path }, root);
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const copy = uniquePath(folder, `${path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "")} copy`);
    await runCore("note.create", { path: copy, text: note.text }, root);
    if (app.get().vault?.root !== root) return;
    await refreshTree();
    await openNote(copy);
  } catch (e) {
    report(e);
  }
}

/** Show a note or a file in Finder (the file manager elsewhere). */
export function revealInFinder(path: string): Promise<void> {
  return revealFile(path, app.get().vault?.root).catch(report);
}

/** Move a note or a folder to the vault trash; its tabs close. */
export async function deleteEntry(path: string): Promise<boolean> {
  const root = app.get().vault?.root;
  if (!root) return false;
  try {
    const opened = [...sessions.keys()].filter((p) => under(p, path));
    await Promise.all(opened.map((p) => save(p)));
    if (app.get().vault?.root !== root) return false;
    if (opened.some(hasUnsaved)) {
      notify("Changes could not be saved. Retry before moving this note to the trash.");
      return false;
    }
    await runCore("note.delete", { path }, root);
    if (app.get().vault?.root !== root) return true;
    for (const open of opened) {
      if (hasUnsaved(open)) continue;
      window.clearTimeout(saveTimers.get(open));
      const shared = sessions.get(open)?.shared;
      if (shared) closeShared(shared);
      sessions.delete(open);
    }
    // A trashed file that was in front gives its place to another tab.
    const { view, file } = app.get();
    if (view === "file" && file && under(file, path)) {
      // The rest of what was trashed goes first, so none of it is what comes forward.
      app.set((s) => ({ tabs: s.tabs.filter((t) => t === file || !under(t, path) || sessions.has(t)) }));
      await closeTab(file);
    }
    const { tabs, active } = app.get();
    const rest = tabs.filter((t) => !under(t, path) || sessions.has(t));
    const lostActive = Boolean(active && !rest.includes(active));
    app.set({ tabs: rest, ...(lostActive ? { active: null, properties: {} } : {}) });
    if (lostActive && rest.length) show(rest[rest.length - 1]);
    await refreshTree();
    notify("Moved to the vault trash");
    return true;
  } catch (e) {
    report(e);
    return false;
  }
}

export async function createFolder(path: string): Promise<void> {
  const root = app.get().vault?.root;
  try {
    await runCore("folder.create", { path }, root);
    await refreshTree();
  } catch (e) {
    report(e);
  }
}

/** A new note as a database row, optionally with one property set. It is not opened. */
export async function createRow(folder: string, key?: string, value?: string, name?: string): Promise<string | null> {
  const path = uniquePath(folder, name?.replace(/[\\/:]/g, "-").replace(/^\.+/, "").trim() || "Untitled");
  const root = app.get().vault?.root;
  try {
    await runCore("note.create", { path, text: "" }, root);
    if (key && value !== undefined) await runCore("props.set", { path, key, value }, root);
    track("note_created");
    await refreshTree();
    return path;
  } catch (e) {
    report(e);
    return null;
  }
}

export async function createNoteIn(folder: string): Promise<void> {
  const path = uniquePath(folder, "Untitled");
  const root = app.get().vault?.root;
  try {
    await runCore("note.create", { path, text: "" }, root);
    track("note_created");
    await refreshTree();
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

/** The note a link's text points at: a full path wins, then the closest note with that name. */
function resolveNote(target: string): string | null {
  const wanted = target.replace(/[#^].*$/, "").replace(/\.md$/i, "").trim().toLowerCase();
  if (!wanted) return null;
  const strip = (p: string) => p.replace(/\.md$/i, "").toLowerCase();
  const notes = [...allNotes()].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return notes.find((p) => strip(p) === wanted) ?? notes.find((p) => strip(p).split("/").pop() === wanted) ?? null;
}

/** Follow a `[[wiki link]]`; a link to a note that does not exist creates it. */
/**
 * Follow a link to a note. It takes the place of the note being read, as a link does in a
 * browser; with `newTab` it opens beside it instead. A note that is already open in another tab
 * is simply brought forward.
 */
export async function openLink(target: string, newTab = false): Promise<void> {
  if (target.startsWith("https://")) return openWeb(target);
  const match = resolveNote(target);
  const ref = /[#^].*$/.exec(target)?.[0];
  if (!match) return createNote(target.replace(/[#^].*$/, "").trim());
  const { active: from, tabs, view } = app.get();
  const replaces = !newTab && view === "note" && from !== null && from !== match && !tabs.includes(match);
  await openNote(match);
  if (replaces && from && app.get().active === match) {
    // The note that was being read gives its place in the tab strip to the one it linked to.
    await save(from);
    if (hasUnsaved(from)) return notify("The previous note stays open because its changes could not be saved.");
    const closing = sessions.get(from)?.shared;
    if (closing) closeShared(closing);
    sessions.delete(from);
    app.set((s) => ({ tabs: s.tabs.filter((t) => t !== match).map((t) => (t === from ? match : t)) }));
  }
  if (ref && app.get().active === match) editor?.reveal(ref);
}

const pad = (n: number) => String(n).padStart(2, "0");
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Where daily notes and templates live. */
export const DAILY_FOLDER = "Daily";
export const TEMPLATE_FOLDER = "Templates";
/** The templates folder as the user spelled it (`templates` is the same folder on a Mac), else the usual name. */
export const templateFolder = () => allFolders().find((f) => f.toLowerCase() === TEMPLATE_FOLDER.toLowerCase()) ?? TEMPLATE_FOLDER;
const inTemplates = (path: string) => path.toLowerCase().startsWith(`${TEMPLATE_FOLDER.toLowerCase()}/`);

/** Fill in the few placeholders a template may use. */
function fillTemplate(text: string, title: string): string {
  const now = new Date();
  const values: Record<string, string> = { date: today(), time: `${pad(now.getHours())}:${pad(now.getMinutes())}`, title };
  return text.replace(/\{\{\s*(date|time|title)\s*\}\}/g, (_, key: string) => values[key]);
}

async function templateText(path: string | null, title: string, root: string | undefined): Promise<string> {
  if (!path) return "";
  const note = await runCore<Note>("note.read", { path }, root).catch(() => null);
  return note ? fillTemplate(note.text, title) : "";
}

/** Open today's note, creating it (from `Templates/Daily.md` if there is one) on first use. */
export async function openDailyNote(): Promise<void> {
  const path = `${DAILY_FOLDER}/${today()}.md`;
  const root = app.get().vault?.root;
  try {
    if (!allNotes().includes(path)) {
      const template = allNotes().find((p) => p.toLowerCase() === `${TEMPLATE_FOLDER}/daily.md`.toLowerCase()) ?? null;
      await runCore("note.create", { path, text: await templateText(template, today(), root) }, root);
      track("note_created");
      await refreshTree();
    }
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

export const templates = () => allNotes().filter(inTemplates);

/** Start a new note with a template's text, beside the note that is open. */
export async function createFromTemplate(template: string): Promise<void> {
  const active = app.get().active;
  const folder = active?.includes("/") && !inTemplates(active) ? active.slice(0, active.lastIndexOf("/")) : "";
  const path = uniquePath(folder, "Untitled");
  const root = app.get().vault?.root;
  try {
    await runCore("note.create", { path, text: await templateText(template, "Untitled", root) }, root);
    track("note_created");
    await refreshTree();
    await openNote(path);
  } catch (e) {
    report(e);
  }
}

export interface NoteVersion {
  at: number;
  size: number;
}

/** Earlier versions of the open note, newest first. */
export async function versions(): Promise<NoteVersion[]> {
  const { active } = app.get();
  if (!active) return [];
  // Say why the list is empty when another folder is serving, rather than "no versions".
  return runCore<NoteVersion[]>("history.list", { path: active }, app.get().vault?.root).catch((e) => (report(e), []));
}

/** Bring back an earlier version of the open note. What it replaces becomes a version too. */
export async function restoreVersion(at: number): Promise<void> {
  const { active } = app.get();
  if (!active) return;
  const root = app.get().vault?.root;
  try {
    await save(active);
    await runCore("history.restore", { path: active, at }, root);
    notify("Restored. The text it replaced is in the history too.");
  } catch (e) {
    report(e);
  }
}

export interface TrashedFile {
  id: string;
  path: string;
  deleted_at: number;
}

export const trashed = () => runCore<TrashedFile[]>("trash.list", {}, app.get().vault?.root).catch((e): TrashedFile[] => (report(e), []));

export async function restoreFromTrash(id: string): Promise<void> {
  const root = app.get().vault?.root;
  try {
    const { path } = await runCore<{ path: string }>("trash.restore", { id }, root);
    await refreshTree();
    if (/\.md$/i.test(path)) await openNote(path);
    else notify(`Restored ${path}`);
  } catch (e) {
    report(e);
  }
}

async function loadNote(target: string): Promise<string | null> {
  const path = resolveNote(target);
  if (!path) return null;
  if (sessions.has(path)) return textOf(path);
  try {
    return toEditor((await runCore<Note>("note.read", { path }, app.get().vault?.root)).text);
  } catch {
    return null;
  }
}

async function onDiskChange(paths: string[]): Promise<void> {
  void refreshTree().catch(() => {});
  app.set((s) => ({ version: s.version + 1 }));
  for (const path of paths) {
    const session = sessions.get(path);
    if (!session || session.shared) continue; // a shared note gets outside edits through its document
    const hash = session.hash;
    let note: Note;
    try {
      note = await runCore<Note>("note.read", { path }, session.root);
    } catch {
      continue; // removed or unreadable; the tab keeps what it has
    }
    if (sessions.get(path) !== session || app.get().vault?.root !== session.root || session.hash !== hash || session.saving) continue;
    if (note.hash === session.hash) continue; // our own save
    if (textOf(path) !== session.saved) {
      app.set({ conflict: path });
      continue;
    }
    const text = toEditor(note.text);
    Object.assign(session, { saved: text, eol: note.eol, hash: note.hash });
    if (path === app.get().active && editor) {
      editor.replaceText(text);
    } else if (editor) {
      session.state = editor.createState(text, path);
    }
  }
}

/** Throw away local edits and take what is on disk. */
export async function reloadFromDisk(path: string): Promise<void> {
  const session = sessions.get(path);
  if (!session || !editor) return;
  if (session.shared?.pending.length) return notify("Retry saving shared changes before reloading this note.");
  const before = textOf(path);
  const note = await runCore<Note>("note.read", { path }, session.root);
  if (sessions.get(path) !== session || app.get().vault?.root !== session.root || textOf(path) !== before || session.shared?.pending.length) return;
  const text = toEditor(note.text);
  Object.assign(session, { saved: text, eol: note.eol, hash: note.hash });
  if (path === app.get().active) editor.replaceText(text);
  else session.state = editor.createState(text, path);
  setDirty(path, false);
  app.set({ conflict: null });
}
