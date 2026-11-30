/** @part-of ui.shell */
import { useEffect, useMemo, useRef, useState } from "react";

import { formatKeys, listCommands, runCommand } from "./commands";
import { allFolders, allNotes, app, moveEntry, createFromTemplate, createNote, getEditor, openNote, type NoteVersion, restoreFromTrash, restoreVersion, templateFolder, templates, type TrashedFile, trashed, versions } from "./workspace";

interface Item {
  key: string;
  label: string;
  hint?: string;
  run(): void;
}

/**
 * How well `text` answers `query`; 0 is no match. Every word typed must be in the text. Letters
 * merely in order count only when they sit close together, so "theme" never picks a long title
 * that happens to hold t, h, e, m, e somewhere.
 */
function score(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return 1000 - at;
  const words = q.split(/\s+/);
  if (words.length > 1 && words.every((w) => t.includes(w))) return 700 - t.indexOf(words[0]);
  let i = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, i);
    if (found < 0) return 0;
    if (i > 0) gaps += found - i;
    i = found + 1;
  }
  return gaps <= q.length ? 500 - gaps : 0;
}

type Mode = "commands" | "notes" | "headings" | "templates" | "trash" | "history" | "move";

const PLACEHOLDER: Record<Mode, string> = {
  commands: "Run a command…",
  notes: "Find or create a note…",
  headings: "Go to a heading…",
  templates: "New note from a template…",
  trash: "Restore from the trash…",
  history: "Restore an earlier version of this note…",
  move: "Move to a folder…",
};
const EMPTY: Record<Mode, string> = {
  commands: "No commands match.",
  notes: "No notes match.",
  headings: "This note has no headings.",
  templates: "No templates yet. Notes in a folder called Templates show up here.",
  trash: "The trash is empty.",
  history: "No earlier versions yet. One is kept when a note changes, at most every few minutes.",
  move: "No folders match.",
};

const noteName = (path: string) => path.split("/").pop()!.replace(/\.md$/i, "");
const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined);

function when(ms: number): string {
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

export function Palette({ mode }: { mode: Mode }) {
  const [trash, setTrash] = useState<TrashedFile[]>([]);
  const [history, setHistory] = useState<NoteVersion[]>([]);
  useEffect(() => {
    if (mode === "trash") void trashed().then(setTrash, () => setTrash([]));
    if (mode === "history") void versions().then(setHistory, () => setHistory([]));
  }, [mode]);
  const moving = app.get().moving;
  // The folder that was open when the box opened; a move chosen here is for a note of that one only.
  const [root] = useState(() => app.get().vault?.root);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const close = () => app.set({ palette: null });

  const items = useMemo<Item[]>(() => {
    const source: Item[] =
      mode === "commands"
        ? listCommands()
            // The palette does not offer to open itself.
            .filter((c) => !c.hidden && c.id !== "palette.commands")
            .map((c) => ({
              key: c.id,
              label: c.title,
              hint: c.keys ? formatKeys(c.keys) : undefined,
              run: () => void runCommand(c.id),
            }))
        : mode === "move"
          ? ["", ...allFolders()]
              .filter((folder) => moving !== null && folder !== (folderOf(moving) ?? "") && folder !== moving && !folder.startsWith(`${moving}/`))
              .map((folder) => ({ key: folder || "/", label: folder || "Top of the vault", run: () => void (moving && moveEntry(moving, folder, root)) }))
        : mode === "headings"
          ? (getEditor()?.headings() ?? []).map((h, i) => ({
              key: `${i}`,
              label: `${"  ".repeat(h.level - 1)}${h.text}`,
              run: () => getEditor()?.goTo(h.pos),
            }))
          : mode === "templates"
            ? templates().map((path) => ({ key: path, label: noteName(path), run: () => void createFromTemplate(path) }))
            : mode === "history"
              ? history.map((v) => ({
                  key: String(v.at),
                  label: new Date(v.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
                  hint: `${when(v.at)} · ${v.size.toLocaleString()} bytes`,
                  run: () => void restoreVersion(v.at),
                }))
            : mode === "trash"
              ? trash.map((t) => ({
                  key: t.id,
                  label: noteName(t.path),
                  hint: [folderOf(t.path), when(t.deleted_at)].filter(Boolean).join(" · "),
                  run: () => void restoreFromTrash(t.id),
                }))
              : allNotes().map((path) => ({ key: path, label: noteName(path), hint: folderOf(path), run: () => void openNote(path) }));
    // A note's headings stay in reading order; everything else is ranked by the match.
    if ((mode === "headings" || mode === "history") && !query.trim()) return source;
    const ranked = source
      // A note is also found by the folder it is in, behind a match on its own name.
      .map((item) => ({ item, s: score(query.trim(), item.label) || (mode === "notes" && item.hint ? score(query.trim(), `${item.hint}/${item.label}`) / 2 : 0) }))
      .filter((r) => r.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 50)
      .map((r) => r.item);
    const name = query.trim();
    if (mode === "notes" && name && !ranked.some((i) => i.label.toLowerCase() === name.toLowerCase())) {
      ranked.push({ key: "+new", label: `Create “${name}”`, run: () => void createNote(name) });
    }
    // No templates yet: the one thing to do here is to make the first.
    if (mode === "templates" && source.length === 0) {
      // A name that starts with a dot would be a hidden file no list shows; the dots are left off.
      const title = name.replace(/^\.+/, "");
      const folder = templateFolder();
      ranked.push({ key: "+template", label: title ? `Create template “${title}”` : "Create a template", hint: `A note in ${folder}`, run: () => void createNote(`${folder}/${title || "Untitled"}`) });
    }
    return ranked;
  }, [mode, query, trash, history, moving]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  return (
    <div className="overlay top" onMouseDown={close}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
          value={query}
          placeholder={PLACEHOLDER[mode]}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
            else if (e.key === "Enter") {
              // The key is used up here: left alone, it went on to add a line to the note that opened.
              e.preventDefault();
              if (!e.nativeEvent.isComposing) choose(items[index]);
            }
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setIndex((i) => Math.min(i + 1, items.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((i) => Math.max(i - 1, 0));
            }
          }}
        />
        <div className="palette-list" ref={list}>
          {items.map((item, i) => (
            <button
              key={item.key}
              className={`palette-row${i === index ? " active" : ""}`}
              onMouseEnter={() => setIndex(i)}
              onClick={() => choose(item)}
            >
              <span>{item.label}</span>
              {item.hint && <span className="palette-hint">{item.hint}</span>}
            </button>
          ))}
          {items.length === 0 && <p className="palette-empty">{query.trim() ? (mode === "commands" ? "No commands match." : "Nothing matches.") : EMPTY[mode]}</p>}
        </div>
      </div>
    </div>
  );
}
