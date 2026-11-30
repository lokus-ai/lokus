/** @part-of ui.file-tree */
import { createPortal } from "react-dom";
import { type MouseEvent as ReactMouseEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Entry } from "../../bridge/core";
import { registerCommands, runCommand, unregisterCommands } from "../../shell/commands";
import { fileMenu, openMenu } from "../../shell/contextMenu";
import { Icon } from "../../shell/Icon";

interface Props {
  /** The folder these are the files of; a command sent for another one is not run. */
  root: string;
  entries: Entry[];
  active: string | null;
  onOpen(path: string): void;
  onNewNote(folder: string): void;
  onNewFolder(path: string): void;
  onRename(from: string, to: string): Promise<boolean>;
  onReveal(): void;
}

/** What the inline text box is doing: renaming a row or naming a new folder. */
type Editing = { kind: "rename"; entry: Entry } | { kind: "folder"; parent: string } | null;

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);
const find = (entries: Entry[], path: string): Entry | null => {
  for (const entry of entries) {
    if (entry.path === path) return entry;
    const inside = path.startsWith(`${entry.path}/`) ? find(entry.children ?? [], path) : null;
    if (inside) return inside;
  }
  return null;
};
const clean = (name: string) => name.trim().replace(/[\\/:]/g, "-");

function NameInput({ initial, depth, onDone }: { initial: string; depth: number; onDone(value: string | null): void }) {
  const [value, setValue] = useState(initial);
  return (
    <input
      className="tree-input"
      style={{ marginLeft: 22 + depth * 14 }}
      autoFocus
      value={value}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => onDone(clean(value) || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") onDone(null);
      }}
    />
  );
}

export function FileTree({ root, entries, active, onOpen, onNewNote, onNewFolder, onRename, onReveal }: Props) {
  const [open, setOpen] = useState<Map<string, boolean>>(() => new Map());
  const tree = useRef<HTMLElement>(null);
  const [reveal, setReveal] = useState<{ path: string } | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  // A note being dragged, and the folder under the pointer ("" is the top of the vault).
  const [drag, setDrag] = useState<{ path: string; over: string | null; x: number; y: number } | null>(null);
  const dragged = useRef(false);

  /** Drag a note or a file onto a folder to move it there; the click that ends a drag opens nothing. */
  const startDrag = (down: ReactMouseEvent, entry: Entry) => {
    if (down.button !== 0) return;
    const from = { x: down.clientX, y: down.clientY };
    let state: { path: string; over: string | null; x: number; y: number } | null = null;
    const move = (e: MouseEvent) => {
      if (!state && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 6) return;
      const at = document.elementFromPoint(e.clientX, e.clientY);
      const row = at?.closest<HTMLElement>(".tree-row[data-path]");
      // On a folder it goes into it; on a file, beside that file; on the empty part, to the top.
      const folder = row ? (row.hasAttribute("aria-expanded") ? row.dataset.path! : parentOf(row.dataset.path!)) : tree.current?.contains(at ?? null) ? "" : null;
      state = { path: entry.path, over: folder === parentOf(entry.path) ? null : folder, x: e.clientX, y: e.clientY };
      setDrag(state);
    };
    const end = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", end);
      window.removeEventListener("keydown", end, true);
      if (!state) return;
      dragged.current = true;
      window.setTimeout(() => (dragged.current = false));
      setDrag(null);
      if (e instanceof MouseEvent && state.over !== null) void runCommand("note.move", { path: state.path, to: state.over, root });
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", end);
    window.addEventListener("keydown", end, true);
  };

  useLayoutEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      const row = [...(tree.current?.querySelectorAll<HTMLElement>(".tree-row") ?? [])].find((el) => el.dataset.path === reveal.path);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  useEffect(() => {
    registerCommands([
      {
        id: "tree.collapseAll",
        title: "Collapse all folders",
        run() {
          const closed = new Map<string, boolean>();
          const collapse = (items: Entry[]) => {
            for (const entry of items) {
              if (entry.kind !== "folder") continue;
              closed.set(entry.path, false);
              collapse(entry.children ?? []);
            }
          };
          collapse(entries);
          setOpen(closed);
          setEditing(null);
        },
      },
      {
        id: "tree.revealActive",
        title: "Reveal active file in sidebar",
        run(a) {
          const path = typeof a.path === "string" ? a.path : active;
          if (!path || !here(a)) return;
          show(path);
          setReveal({ path });
        },
      },
      {
        id: "tree.rename",
        title: "Rename the open note or file…",
        run(a) {
          const entry = here(a) ? find(entries, typeof a.path === "string" ? a.path : (active ?? "")) : null;
          if (!entry) return;
          show(entry.path);
          setEditing({ kind: "rename", entry });
        },
      },
      {
        id: "tree.newFolder",
        title: "New folder",
        run(a) {
          if (!here(a)) return;
          const parent = typeof a.folder === "string" ? a.folder : "";
          if (parent) show(`${parent}/`);
          else onReveal();
          setEditing({ kind: "folder", parent });
        },
      },
      {
        id: "tree.newNote",
        title: "New note in a folder",
        hidden: true,
        run(a) {
          if (!here(a)) return;
          const parent = typeof a.folder === "string" ? a.folder : "";
          if (parent) show(`${parent}/`);
          onNewNote(parent);
        },
      },
    ]);
    return () => unregisterCommands(["tree.collapseAll", "tree.revealActive", "tree.rename", "tree.newFolder", "tree.newNote"]);
  }, [root, entries, active, onReveal, onNewNote]);

  const here = (a: Record<string, unknown>) => typeof a.root !== "string" || a.root === root;
  /** Open the folders above a path and bring the sidebar out. */
  const show = (path: string) => {
    setOpen((prev) => {
      const next = new Map(prev);
      for (let folder = parentOf(path); folder; folder = parentOf(folder)) next.set(folder, true);
      return next;
    });
    onReveal();
  };
  const toggle = (path: string) =>
    setOpen((prev) => {
      const expanded = prev.get(path) ?? Boolean(active?.startsWith(`${path}/`));
      return new Map(prev).set(path, !expanded);
    });
  // New things go inside the folder that was clicked, or beside the file that was.
  const menu = (e: Parameters<typeof openMenu>[0], entry: Entry | null) => {
    if (!entry) return openMenu(e, "Files", [{ id: "tree.newNote", label: "New note" }, { id: "tree.newFolder", label: "New folder" }], { args: { folder: "" } });
    if (entry.kind !== "folder") return fileMenu(e, entry.path, "tree", parentOf(entry.path));
    openMenu(e, entry.name, [
      { id: "tree.newNote", label: "New note" },
      { id: "tree.newFolder", label: "New folder" },
      null,
      { id: "tree.rename", label: "Rename" },
      { id: "note.trash", label: "Move to trash", danger: true },
    ], { args: { path: entry.path, folder: entry.path } });
  };

  const finishRename = async (entry: Entry, value: string | null) => {
    setEditing(null);
    if (!value) return;
    const name = entry.kind === "note" ? `${value.replace(/\.md$/i, "")}.md` : value;
    if (name === entry.name) return;
    const to = join(parentOf(entry.path), name);
    if (!(await onRename(entry.path, to)) || entry.kind !== "folder") return;
    setOpen((prev) => {
      const next = new Map(prev);
      for (const [path, expanded] of prev) {
        if (path !== entry.path && !path.startsWith(`${entry.path}/`)) continue;
        next.delete(path);
        next.set(`${to}${path.slice(entry.path.length)}`, expanded);
      }
      return next;
    });
  };
  const finishFolder = (parent: string, value: string | null) => {
    setEditing(null);
    if (value) onNewFolder(join(parent, value));
  };

  const rows = (items: Entry[], depth: number, parent: string) => (
    <>
      {editing?.kind === "folder" && editing.parent === parent && (
        <NameInput initial="New folder" depth={depth} onDone={(v) => finishFolder(parent, v)} />
      )}
      {items.map((entry) => {
        const indent = { paddingLeft: 10 + depth * 14 };
        if (editing?.kind === "rename" && editing.entry.path === entry.path) {
          const initial = entry.kind === "note" ? entry.name.replace(/\.md$/i, "") : entry.name;
          return <NameInput key={entry.path} initial={initial} depth={depth} onDone={(v) => finishRename(entry, v)} />;
        }
        if (entry.kind === "folder") {
          const expanded = open.get(entry.path) ?? Boolean(active?.startsWith(`${entry.path}/`));
          return (
            <div key={entry.path}>
              <button
                className={`tree-row${drag?.over === entry.path ? " drop" : ""}`}
                style={indent}
                aria-expanded={expanded}
                data-path={entry.path}
                onClick={() => toggle(entry.path)}
                onContextMenu={(e) => menu(e, entry)}
                onKeyDown={(e) => menu(e, entry)}
              >
                <span className={`tree-caret${expanded ? " open" : ""}`}><Icon name="chevron" size={14} /></span>
                <span className="tree-name">{entry.name}</span>
              </button>
              {expanded && rows(entry.children ?? [], depth + 1, entry.path)}
            </div>
          );
        }
        const isNote = entry.kind === "note";
        return (
          <button
            key={entry.path}
            className={`tree-row${entry.path === active ? " active" : ""}${drag?.path === entry.path ? " dragged" : ""}`}
            style={indent}
            data-path={entry.path}
            onMouseDown={(e) => startDrag(e, entry)}
            onClick={() => !dragged.current && onOpen(entry.path)}
            onContextMenu={(e) => menu(e, entry)}
            onKeyDown={(e) => menu(e, entry)}
          >
            <span className="tree-caret"><Icon name={isNote ? "note" : "file"} size={14} /></span>
            <span className="tree-name">{isNote ? entry.name.replace(/\.md$/i, "") : entry.name}</span>
          </button>
        );
      })}
    </>
  );

  return (
    <nav ref={tree} className={`tree${drag?.over === "" ? " drop" : ""}${drag ? " dragging" : ""}`} aria-label="Files" tabIndex={-1} onContextMenu={(e) => menu(e, null)}>
      {entries.length === 0 && !editing && <p className="tree-empty">This vault is empty. Right-click to add a note.</p>}
      {rows(entries, 0, "")}
      {/* On the page itself, so the sidebar's edge does not cut it. */}
      {drag && createPortal(
        <div className="tree-ghost" style={{ left: drag.x + 12, top: drag.y + 8 }}>
          {drag.path.slice(drag.path.lastIndexOf("/") + 1).replace(/\.md$/i, "")}
          {drag.over !== null && <span> → {drag.over || "Top of the vault"}</span>}
        </div>,
        document.body,
      )}
    </nav>
  );
}
