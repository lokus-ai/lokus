/** @part-of ui.tasks */
import { track } from "../../bridge/analytics";
import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Icon } from "../../shell/Icon";
import { useStore } from "../../shell/store";
import { registerCommands, runCommand, unregisterCommands } from "../../shell/commands";
import { showContextMenu, type ContextMenuItem } from "../../shell/contextMenu";
import { app, deleteEntry, getEditor, notify, retainTaskChanges } from "../../shell/workspace";
import { Face } from "../profile/Profile";
import { columnOrder, columnsOf, dueText, editTask, inOrder, isDone, loadTasks, placesFor, placeTask, PRIORITIES, recordTask, STATUSES, statusName, type Task, type TaskField } from "./data";
import { SaveFeedback, SetAssignee, SetDue, SetPriority } from "./TaskProfile";

interface Props {
  version: number;
  onOpen(path: string): void;
}

interface TaskWrite {
  message?: string;
  error?: string;
  retry?: () => void;
  intent?: { task: Task; field: TaskField; value: string | null };
}

/** How much a task matters, as three bars that fill up; the most pressing is marked on its own. */
export function Priority({ level }: { level: string }) {
  const at = PRIORITIES.indexOf(level);
  if (at < 0) return <span className="task-priority none" title="No priority" />;
  if (at === 0) return <span className="task-priority urgent" title="Urgent">!</span>;
  return (
    <span className={`task-priority bars-${4 - at}`} title={level.replace(/^./, (c) => c.toUpperCase())}>
      <i />
      <i />
      <i />
    </span>
  );
}

/** What a task carries besides its title: who it is for, how it is labelled, whose it is, when it is due. */
function Facts({ task, onOpenCustomer, children }: { task: Task; onOpenCustomer?(name: string): void; children?: ReactNode }) {
  return (
    <span className="task-facts">
      {task.customer && (
        <span
          className="task-chip"
          data-open
          title={`Open ${task.customer}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onOpenCustomer?.(task.customer);
          }}
        >
          {task.customer}
        </span>
      )}
      {task.labels.map((label) => (
        <span key={label} title={label} className={`task-chip label${label.includes("churn") ? " risk" : ""}`}>
          {label}
        </span>
      ))}
      {children}
    </span>
  );
}

/**
 * The team's work as a board: a column for each place a task can stand, cards dragged between
 * them. Or as one list, grouped the same way. A task is a note; opening a card opens it.
 */
export default function TasksBoard({ version, onOpen }: Props) {
  const board = useStore(app, (s) => s.active);
  const root = useStore(app, (s) => s.vault?.root);
  const order = useStore(app, (s) => s.properties.order);
  const readOnly = useStore(app, (s) => s.sync.role === "viewer");
  const saved = useStore(app, (s) => (board ? s.saves[board] ?? "saved" : "saved"));
  const busy = useRef(new Set<string>());
  /** Dropped cards are written one drop after another; `waiting` counts the drops not yet written. */
  const writing = useRef<Promise<void>>(Promise.resolve());
  const waiting = useRef(0);
  const latest = useRef<Task[]>([]);
  const [writes, renderWrites] = useState<Record<string, TaskWrite>>({});
  const writesRef = useRef(writes);
  const setWrites = (update: (now: Record<string, TaskWrite>) => Record<string, TaskWrite>) => {
    writesRef.current = update(writesRef.current);
    renderWrites(writesRef.current);
  };
  const [loadError, setLoadError] = useState("");
  const [columnEdit, setColumnEdit] = useState<{ from: string | null; value: string } | null>(null);
  const dismissMenu = useRef<(() => void) | null>(null);
  const actions = useRef<Record<string, (args: Record<string, unknown>) => unknown>>({});
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [mode, setMode] = useState<"board" | "list">(() => (localStorage.getItem("lokus.tasks.mode") === "list" ? "list" : "board"));
  const [query, setQuery] = useState("");
  const [showDone, setShowDone] = useState(true);
  const [adding, setAdding] = useState<string | null>(null);
  /** The card being carried: which one, the column under it, and where to draw it. */
  const [drag, setDrag] = useState<{ path: string; over: string | null; at: number; x: number; y: number; width: number } | null>(null);
  const [tick, setTick] = useState(0);

  useLayoutEffect(() => {
    if (board && root) return retainTaskChanges(board, root, () => busy.current.size > 0 || waiting.current > 0 || Object.values(writesRef.current).some((write) => Boolean(write.intent)));
  }, [board, root]);

  useEffect(() => {
    let current = true;
    void loadTasks()
      // While dropped cards are still being written the files are behind the board: read after.
      .then((found) => { if (current && waiting.current === 0) { setTasks(found); setLoadError(""); } })
      .catch(() => { if (current) setLoadError("Tasks could not be loaded. Try again."); });
    return () => {
      current = false;
    };
  }, [version, tick]);

  const all = [...(tasks ?? [])];
  for (const write of Object.values(writes)) {
    const held = write.intent?.task;
    if (held && !all.some((task) => task.path === held.path)) all.push(held);
  }
  latest.current = all;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((t) => writes[t.path]?.intent || !q || [t.key, t.title, t.customer, t.assignee, ...t.labels].some((v) => v.toLowerCase().includes(q)));
  }, [all, query, writes]);
  const statuses = columnsOf(all, columnOrder(order));
  const columns = statuses.filter((c) => showDone || c !== "done" || shown.some((task) => task.status === c && writes[task.path]?.intent));

  const change = async (task: Task, field: TaskField, value: string | null) => {
    if (readOnly || busy.current.has(task.path) || task[field] === (value ?? "")) return;
    const held = writesRef.current[task.path]?.intent;
    if (held && (held.field !== field || held.value !== value)) return;
    busy.current.add(task.path);
    const intent = { task, field, value };
    setWrites((now) => ({ ...now, [task.path]: { intent } }));
    try {
      await editTask(task, field, value);
      setWrites((now) => { const next = { ...now }; delete next[task.path]; return next; });
      await loadTasks().then((found) => { setTasks(found); setLoadError(""); }, () => setLoadError("Saved, but tasks could not be reloaded. Try again."));
    } catch (error) {
      setWrites((now) => ({ ...now, [task.path]: { intent, error: error instanceof Error ? error.message : "Could not save this task.", retry: () => void change(task, field, value) } }));
    } finally {
      busy.current.delete(task.path);
      setTick((t) => t + 1);
    }
  };
  /** Drop a card in `status`, above the `at`-th of the cards shown there (or after the last). */
  const place = async (dropped: Task, status: string, at: number) => {
    if (readOnly || writesRef.current[dropped.path]?.intent) return;
    // The cards as they now stand, drops still being written included.
    const now = latest.current;
    const task = now.find((t) => t.path === dropped.path) ?? dropped;
    const column = now.filter((t) => (t.status || "todo") === status);
    const seen = shown.filter((t) => (t.status || "todo") === status && t.path !== task.path);
    const rest = column.filter((t) => t.path !== task.path);
    const before = (seen[at] && rest.find((t) => t.path === seen[at].path)) ?? null;
    const to = before ? rest.indexOf(before) : rest.length;
    if ((task.status || "todo") === status && column.indexOf(task) === to) return;
    track("action", { feature: "tasks", action: "placed", in: status });
    // Show it where it was dropped at once, with the places the files are about to get, so a
    // drop made before they are written is worked out from where the cards now are.
    const places = placesFor(task, column, before);
    const next = now
        .map((t) => {
          const placed = places.find((p) => p.task.path === t.path);
          if (!placed) return t;
          if (t.path !== task.path || t.status === status) return { ...t, position: placed.position };
          // A drop into another column writes that column's name, so the next drop of this card
          // expects it. A reorder leaves the status as its note spells it ("In Progress").
          return { ...t, position: placed.position, status, expected: { ...t.expected, status } };
        })
        .sort(inOrder);
    latest.current = next;
    setTasks(next);
    // One drop's files are written after the last drop's, and the board is read again once all are.
    const turn = writing.current.then(() => placeTask(task, status, places));
    writing.current = turn.catch(() => {});
    waiting.current += 1;
    try {
      await turn;
    } catch (error) {
      notify(error instanceof Error ? error.message : "The task could not be moved.");
    } finally {
      waiting.current -= 1;
      if (waiting.current === 0) setTick((t) => t + 1);
    }
  };
  const cancel = (path: string) => {
    if (busy.current.has(path) || !writesRef.current[path]?.error || !writesRef.current[path]?.intent) return;
    setWrites((now) => { const next = { ...now }; delete next[path]; return next; });
  };
  const add = async (status: string, title: string) => {
    if (readOnly) return;
    track("action", { feature: "tasks", action: "created", in: status });
    setAdding(null);
    if (!title.trim()) return;
    await recordTask({ title: title.trim(), status }).catch((e) => notify(e instanceof Error ? e.message : "The task could not be created."));
    setTick((t) => t + 1);
  };
  const openCustomer = (name: string) => onOpen(`customers/${name}.md`);

  const remove = async (task: Task) => {
    if (readOnly || app.get().vault?.root !== task.root || busy.current.has(task.path) || writesRef.current[task.path]?.intent) return;
    busy.current.add(task.path);
    setWrites((now) => ({ ...now, [task.path]: { message: "Moving to trash…" } }));
    try {
      if (await deleteEntry(task.path)) {
        setWrites((now) => { const next = { ...now }; delete next[task.path]; return next; });
        setTick((t) => t + 1);
      } else setWrites((now) => ({ ...now, [task.path]: { error: "The task was not moved to trash.", retry: () => void remove(task) } }));
    } finally { busy.current.delete(task.path); }
  };
  const writeColumn = async (from: string | null, value: string | null) => {
    if (readOnly || !board || !root) return;
    const status = value === null ? null : value.trim().replace(/\s+/g, " ").toLowerCase();
    if (value !== null && (!status || [...status].length > 30 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))) return notify("Use a column name of 1–30 characters on one line.");
    try {
      const latest = await loadTasks();
      if (app.get().active !== board || app.get().vault?.root !== root || app.get().view !== "note" || app.get().properties.view !== "tasks" || app.get().sync.role === "viewer") return;
      // One-per-line column lists are not read here; refuse rather than rewrite and drop them.
      const text = getEditor()?.text ?? "";
      if (/^order:[ \t]*\n[ \t]+-/m.test(text.startsWith("---") ? text.slice(0, Math.max(0, text.indexOf("\n---", 3))) : "")) return notify("This board lists its columns one per line. Write them as order: [a, b] to change columns here.");
      const current = columnOrder(app.get().properties.order);
      if (from && !columnsOf(latest, current).includes(from)) return notify("That column changed elsewhere. Try again.");
      if (from && (STATUSES.includes(from) || latest.some((t) => t.status === from))) return notify("Move all tasks out of this custom column before renaming or removing it.");
      if (status && status !== from && columnsOf(latest, current).includes(status)) return notify("A column with that name already exists.");
      const next = current.filter((s) => s !== from);
      if (status) next.push(status);
      getEditor()?.setProperty("order", next);
      setColumnEdit(null);
    } catch { notify("Columns could not be changed. Try again."); }
  };
  /** What a card says while a change to it is on its way, or when it did not go through. */
  // Priority, assignee and due date are changed on the card or the row itself; a viewer only reads them.
  // They stay enabled while one is being saved (a second change then is ignored), so the keyboard keeps its place.
  const still = () => readOnly || Boolean(loadError);
  const priority = (task: Task) => <SetPriority value={task.priority} disabled={still()} onChange={(v) => void change(task, "priority", v)} />;
  const who = (task: Task) => <SetAssignee value={task.assignee} disabled={still()} onChange={(v) => void change(task, "assignee", v)} />;
  const due = (task: Task) => <SetDue value={task.due} late={Boolean(dueText(task.due)?.late) && !isDone(task)} disabled={still()} onChange={(v) => void change(task, "due", v)} />;
  const feedback = (task: Task) => writes[task.path] && (
    <span role="status" className={`task-card-status ${writes[task.path].error ? "task-error" : "task-save"}`} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      {writes[task.path].intent && <span>{writes[task.path].intent!.field}: {writes[task.path].intent!.value || "None"}{writes[task.path].error ? " — not saved. " : " — "}</span>}
      {writes[task.path].error ?? writes[task.path].message ?? "Saving…"}
      {writes[task.path].retry && <button className="link" disabled={readOnly || busy.current.has(task.path)} onClick={() => void runCommand("tasks.retry", { path: task.path, board, root })}>Retry</button>}
      {writes[task.path].error && writes[task.path].intent && <button className="link" onClick={() => void runCommand("tasks.cancel", { path: task.path, board, root })}>Cancel change</button>}
    </span>
  );

  actions.current = {
    "tasks.retry": (args) => { if (typeof args.path === "string") writesRef.current[args.path]?.retry?.(); },
    "tasks.cancel": (args) => { if (typeof args.path === "string") cancel(args.path); },
    "tasks.move": (args) => { const task = all.find((t) => t.path === args.path); if (task && typeof args.to === "string") return change(task, "status", args.to); },
    "tasks.trash": (args) => { const task = all.find((t) => t.path === args.path); if (task) return remove(task); },
    "tasks.column.add": (args) => typeof args.name === "string" ? writeColumn(null, args.name) : setColumnEdit({ from: null, value: "" }),
    "tasks.column.rename": (args) => { if (typeof args.status === "string" && statuses.includes(args.status) && !STATUSES.includes(args.status) && !all.some((t) => t.status === args.status)) return typeof args.name === "string" ? writeColumn(args.status, args.name) : setColumnEdit({ from: args.status, value: args.status }); },
    "tasks.column.remove": (args) => { if (typeof args.status === "string") return writeColumn(args.status, null); },
  };
  useEffect(() => {
    const ids = Object.keys(actions.current);
    registerCommands(ids.map((id) => ({ id, title: id.replaceAll(".", " "), hidden: true, run: (args) => {
      if (app.get().view === "note" && app.get().properties.view === "tasks" && (id === "tasks.cancel" || app.get().sync.role !== "viewer") && (!args.board || args.board === app.get().active) && (!args.root || args.root === app.get().vault?.root)) return actions.current[id]?.(args);
    } })));
    return () => { dismissMenu.current?.(); unregisterCommands(ids); };
  }, []);
  useEffect(() => { dismissMenu.current?.(); }, [tasks, order, board, readOnly]);

  const menu = (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, task?: Task, status?: string) => {
    if ((event.target as HTMLElement).closest("input, textarea, select, [contenteditable=true]")) return;
    if ("key" in event && event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    const element = event.currentTarget;
    const box = element.getBoundingClientRect();
    const snapshot = app.get();
    const populated = all.some((t) => t.status === status);
    const custom = Boolean(status && !STATUSES.includes(status));
    const items: (ContextMenuItem | null)[] = task ? [
      { id: "note.open", label: "Open task" },
      null,
      ...statuses.filter((to) => to !== (task.status || "todo")).map((to) => ({ id: `tasks.move:${to}`, label: `Move to ${statusName(to)}` })),
      null, { id: "tasks.trash", label: "Move task to trash", disabled: Boolean(writes[task.path]?.intent), danger: true },
    ] : custom ? [
      { id: "tasks.column.add", label: "Add column" },
      { id: "tasks.column.rename", label: populated ? "Rename column (move its tasks out first)" : "Rename column", disabled: populated },
      null, { id: "tasks.column.remove", label: populated ? "Remove column (move its tasks out first)" : "Remove column", disabled: populated, danger: true },
    ] : [
      // The five usual columns always stay; only a column the team added can be renamed or removed.
      { id: "tasks.column.add", label: "Add column" },
    ];
    dismissMenu.current = showContextMenu("clientX" in event ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom }, task ? `Task ${task.key}` : `Column ${statusName(status ?? "")}`, items, {
      valid: () => element.isConnected && app.get().view === "note" && app.get().properties.view === "tasks" && app.get().active === board && app.get().vault?.root === snapshot.vault?.root && app.get().version === snapshot.version && app.get().sync.role !== "viewer" && (!task || !busy.current.has(task.path)),
      subscribe: (check) => {
        element.classList.add("task-context-target");
        const stop = app.subscribe(check);
        return () => { stop(); element.classList.remove("task-context-target"); };
      },
      restoreFocus: () => element.focus({ preventScroll: true }),
      run: (id) => { const [name, to] = id.split(":"); void runCommand(name, { path: task?.path, status, to, board, root: snapshot.vault?.root }).catch(() => notify("That task action could not be completed.")); },
    });
  };

  /** The column under the pointer, and how many of its cards sit above the pointer. */
  const spotAt = (x: number, y: number, carried: string) => {
    const column = document.elementFromPoint(x, y)?.closest("[data-status]") as HTMLElement | null;
    if (!column) return { over: null, at: 0 };
    const cards = [...column.querySelectorAll<HTMLElement>("[data-task-path]")].filter((el) => el.dataset.taskPath !== carried);
    return { over: column.dataset.status ?? null, at: cards.filter((el) => { const box = el.getBoundingClientRect(); return box.top + box.height / 2 < y; }).length };
  };
  const start = (e: PointerEvent, task: Task) => {
    // A viewer cannot move a card, and still opens it with a click.
    if (e.button !== 0 || busy.current.has(task.path) || writesRef.current[task.path]?.intent || (e.target as HTMLElement).closest("button, input, select, label, .task-chip[data-open]")) return;
    const from = { x: e.clientX, y: e.clientY };
    // Where on the card it was picked up, so the card stays under the pointer the same way.
    const box = e.currentTarget.getBoundingClientRect();
    const grip = { x: e.clientX - box.left, y: e.clientY - box.top };
    let moved = false;
    const onMove = (ev: globalThis.PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - from.x) + Math.abs(ev.clientY - from.y) < 5) return;
      moved = true;
      if (readOnly) return;
      setDrag({ path: task.path, ...spotAt(ev.clientX, ev.clientY, task.path), x: ev.clientX - grip.x, y: ev.clientY - grip.y, width: box.width });
    };
    const stop = (ev: globalThis.PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      setDrag(null);
      if (!moved) return onOpen(task.path);
      if (readOnly) return;
      const spot = spotAt(ev.clientX, ev.clientY, task.path);
      if (spot.over !== null) void place(task, spot.over, spot.at);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
  };

  const newCard = (status: string) =>
    adding === status ? (
      <input
        className="task-new-input"
        autoFocus
        placeholder="What needs doing?"
        aria-label={`New task in ${statusName(status)}`}
        onBlur={(e) => void add(status, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") setAdding(null);
        }}
      />
    ) : null;

  if (tasks === null) return <p role="status">{loadError || "Loading tasks…"}{loadError && <button className="link" onClick={() => setTick((t) => t + 1)}>Retry</button>}</p>;
  return (
    <div className="tasks">
      <header className="custs-head">
        <h1>Tasks</h1>
        <div className="segmented">
          <button className={mode === "board" ? "active" : ""} onClick={() => (setMode("board"), localStorage.setItem("lokus.tasks.mode", "board"))}>
            Board
          </button>
          <button className={mode === "list" ? "active" : ""} onClick={() => (setMode("list"), localStorage.setItem("lokus.tasks.mode", "list"))}>
            List
          </button>
        </div>
        <button className="link" onClick={() => setShowDone((s) => !s)}>
          {showDone ? "Hide done" : "Show done"}
        </button>
        <label className="custs-search">
          <Icon name="search" size={14} />
          <input placeholder="Find a task" value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button className="link" disabled={readOnly} onClick={() => setColumnEdit({ from: null, value: "" })}>Add column</button>
        <button className="custs-new" disabled={readOnly} onClick={() => setAdding("todo")}>
          <Icon name="plus" size={14} />
          New task
        </button>
      </header>
      {saved !== "saved" && <SaveFeedback path={board} label="Board layout" />}
      {loadError && <p className="task-error" role="alert">{loadError}<button className="link" onClick={() => setTick((t) => t + 1)}>Retry</button></p>}
      {columnEdit && <form className="task-column-edit" onSubmit={(e) => { e.preventDefault(); void writeColumn(columnEdit.from, columnEdit.value); }}>
        <input className="task-new-input" autoFocus aria-label="Column name" value={columnEdit.value} onChange={(e) => setColumnEdit({ ...columnEdit, value: e.target.value })} onKeyDown={(e) => { if (e.key === "Escape") setColumnEdit(null); }} />
        <button className="link" type="submit">{columnEdit.from ? "Rename column" : "Add column"}</button>
        <button className="link" type="button" onClick={() => setColumnEdit(null)}>Cancel</button>
      </form>}

      {mode === "board" ? (
        <div className="task-board">
          {columns.map((status) => {
            const cards = shown.filter((t) => (t.status || "todo") === status);
            return (
              <section key={status} data-status={status} tabIndex={0} onContextMenu={(e) => menu(e, undefined, status)} onKeyDown={(e) => menu(e, undefined, status)} className={`task-col${drag?.over === status ? " over" : ""}`}>
                <h2>
                  <span className={`task-dot ${status}`} />
                  {statusName(status)}
                  <span>{cards.length}</span>
                  <button disabled={readOnly} title={`Add a task to ${statusName(status)}`} onClick={() => setAdding(status)}>
                    <Icon name="plus" size={13} />
                  </button>
                </h2>
                {!STATUSES.includes(status) && <div className="task-column-actions">
                  <button className="link" disabled={readOnly || all.some((t) => t.status === status)} title="Only empty custom columns can be renamed" onClick={() => setColumnEdit({ from: status, value: status })}>Rename</button>
                  <button className="link" disabled={readOnly || all.some((t) => t.status === status)} title="Move all tasks out before removing this column" onClick={() => void writeColumn(status, null)}>Remove</button>
                </div>}
                {newCard(status)}
                {cards.map((task, i) => (
                  <article key={task.path} data-task-path={task.path} tabIndex={0} aria-label={`Task ${task.title}`} onContextMenu={(e) => menu(e, task)} onKeyDown={(e) => (e.key === "Enter" && e.target === e.currentTarget ? onOpen(task.path) : menu(e, task))} className={`task-card${drag?.path === task.path ? " dragging" : ""}${drag?.over === status && drag.path !== task.path && cards.filter((c) => c.path !== drag.path).indexOf(task) === drag.at ? " drop-above" : ""}${drag?.over === status && i === cards.length - 1 && drag.path !== task.path && drag.at >= cards.filter((c) => c.path !== drag.path).length ? " drop-below" : ""}`} onPointerDown={(e) => start(e, task)}>
                    <div className="task-card-top">
                      {priority(task)}
                      <span className="task-key">{task.key}</span>
                    </div>
                    <span className="task-title">{task.title}</span>
                    <Facts task={task} onOpenCustomer={openCustomer}>{due(task)}{who(task)}</Facts>
                    {feedback(task)}
                  </article>
                ))}
                {cards.length === 0 && adding !== status && <p className="task-none">Nothing here</p>}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="task-list">
          <div className="task-row task-row-head" aria-hidden="true">
            <span />
            <span className="task-key">No.</span>
            <span>Task</span>
            <span>Labels</span>
            <span>Assignee</span>
            <span>Due</span>
          </div>
          {columns.map((status) => {
            const rows = shown.filter((t) => (t.status || "todo") === status);
            if (rows.length === 0 && adding !== status) return null;
            return (
              <section key={status}>
                <h2>
                  <span className={`task-dot ${status}`} />
                  {statusName(status)}
                  <span>{rows.length}</span>
                </h2>
                {newCard(status)}
                {rows.map((task) => {
                  return (
                    <article key={task.path} data-task-path={task.path} tabIndex={0} aria-label={`Task ${task.title}`} onContextMenu={(e) => menu(e, task)} onKeyDown={(e) => (e.key === "Enter" && e.target === e.currentTarget ? onOpen(task.path) : menu(e, task))} className="task-row" onClick={() => onOpen(task.path)}>
                      {priority(task)}
                      <span className="task-key">{task.key}</span>
                      <span className="task-row-title" title={task.title}>{task.title}</span>
                      <Facts task={task} onOpenCustomer={openCustomer} />
                      {who(task)}
                      {due(task)}
                      {feedback(task)}
                    </article>
                  );
                })}
              </section>
            );
          })}
        </div>
      )}
      {drag &&
        (() => {
          const carried = all.find((t) => t.path === drag.path);
          return carried ? (
            // The card itself follows the pointer; it lets clicks through so the column under it can be found.
            <article className="task-card carried" style={{ left: drag.x, top: drag.y, width: drag.width }}>
              <div className="task-card-top">
                <span className="task-key">{carried.key}</span>
                <Priority level={carried.priority} />
              </div>
              <p>{carried.title}</p>
              <Facts task={carried}>{carried.due && <span className="task-due">{dueText(carried.due)?.text}</span>}{carried.assignee && <span className="task-who"><Face name={carried.assignee} /></span>}</Facts>
            </article>
          ) : null;
        })()}
      {all.length === 0 && (
        <div className="custs-empty">
          <p>No tasks yet</p>
          <span>Add one here, or ask the assistant to turn what customers are saying into tasks.</span>
        </div>
      )}
    </div>
  );
}
