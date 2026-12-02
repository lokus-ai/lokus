/** @part-of ui.ai */
import { fileMenu, type MenuEvent, openMenu } from "../../shell/contextMenu";
import { Settle } from "../../shell/Settle";
import { ConnectModel, useModel } from "./Connect";
import { HelperBlock, ResearchCard } from "./Helpers";
import lokusMark from "./lokus.svg";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { type Entry, runCore, vaultFileUrl } from "../../bridge/core";

import { Icon } from "../../shell/Icon";
import { type Command, listCommands, runCommand } from "../../shell/commands";
import { useStore } from "../../shell/store";
import { allFiles, app, getEditor, notify, openNote, renderMarkdown } from "../../shell/workspace";
import { aiSettings, onAiSettings, changeAiConfig } from "../../bridge/ai";
import { type CalEvent, runCalendar } from "../../bridge/calendar";
import { CALENDAR, calendarDetail } from "./calendarWords";
import { Logo } from "../connections/logos";
import { type Customer, loadCustomers, show as shown, threads, tone } from "../customers/data";
import { fileName, fileTag, kindOf } from "../files/files";
import { answer, answerAll, attachFile, chat,
  compactChat, detach, forgetChat, type Item, type Kept, type Target,
  type Usage, keptChats, openChat, reply, sendDraft, stop } from "./chat";
import { ModelPicker } from "./ModelPicker";

const TOOLS: Record<string, (input: Record<string, unknown>) => string> = {
  web_search: (i) => `Searching the web for “${String(i.query ?? "")}”`,
  web_read: (i) => `Reading ${String(i.url ?? "a page").replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}`,
  helper_send: (i) => `Asking ${String(i.id ?? "a helper")} again`,
  helper_read: (i) => `Reading what ${String(i.id ?? "a helper")} did`,
  helper_stop: (i) => `Stopping ${String(i.id ?? "a helper")}`,
  write_findings: () => "Writing its findings",
  search_notes: (i) => `Searching notes for “${String(i.query ?? "")}”`,
  read_note: (i) => `Reading ${String(i.path ?? "a note")}`,
  list_folder: (i) => `Looking in ${String(i.path || "the vault")}`,
  move_note: (i) => `Move ${String(i.path ?? "a note")} to ${String(i.to ?? "")}`,
  open_note: (i) => `Opening ${String(i.path ?? "a note")}`,
  show_graph: () => "Showing the graph",
  get_backlinks: (i) => `Finding links to ${String(i.path ?? "a note")}`,
  create_note: (i) => `Create ${String(i.path ?? "a note")}`,
  read_file: (i) => `Reading ${String(i.path ?? "a file")}`,
  list_files: (i) => `Looking at the files in ${String(i.folder || "the vault")}`,
  create_file: (i) => `Create ${String(i.path ?? "a file")}`,
  create_pdf: (i) => `Create ${String(i.path ?? "a PDF")}`,
  edit_note: (i) => `Edit ${String(i.path ?? "a note")}`,
  set_property: (i) => `Set ${String(i.key ?? "a property")} on ${String(i.path ?? "a note")}`,
  list_customers: () => "Looking at your customers",
  load_tools: (i) => {
    const services = [...new Set((Array.isArray(i.names) ? i.names : []).map((n) => String(n).split("__")[1]).filter(Boolean))];
    return services.length ? `Getting ${services.map((s) => s.replace(/^./, (c) => c.toUpperCase())).join(" and ")} ready` : "Getting tools ready";
  },
  list_tasks: () => "Looking at the board",
  record_task: (i) => (i.key ? `Update ${String(i.key)}${i.status ? `: ${String(i.status)}` : ""}` : `Add a task: ${String(i.title ?? "")}`),
  remember: (i) => `Remembered: ${String(i.fact ?? "")}`,
  record_customer: (i) => {
    const event = i.event as { title?: string; kind?: string } | undefined;
    const person = i.person as { name?: string } | undefined;
    const what = event?.title ? `: ${event.title}` : person?.name ? `: ${person.name}` : "";
    return `Record ${String(i.name ?? i.customer ?? "a customer")}${what}`;
  },
};

/** The connected service a tool belongs to, and the tool's own name; null for a tool that is ours. */
function service(name: string): { id: string; tool: string } | null {
  const [, id, tool] = name.match(/^mcp__(.+?)__(.+)$/) ?? [];
  return tool ? { id, tool } : null;
}

const titled = (word: string) => word.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

export function describe(name: string, input: Record<string, unknown>): string {
  if (TOOLS[name]) return TOOLS[name](input);
  if (CALENDAR[name]) return CALENDAR[name](input);
  const from = service(name);
  return from ? `${titled(from.id)}: ${from.tool.replace(/^[a-z]+-/, "").replace(/[-_]+/g, " ")}` : name;
}

/** What a change would do, shown before the person allows it. */
function detail(name: string, input: Record<string, unknown>): string {
  if (name === "edit_note") return input.old_text ? `− ${String(input.old_text)}\n+ ${String(input.new_text ?? "")}` : `+ ${String(input.new_text ?? "")}`;
  if (name === "create_note" || name === "create_file" || name === "create_pdf") return String(input.text ?? "");
  if (name === "set_property") return `${String(input.key)}: ${JSON.stringify(input.value)}`;
  return JSON.stringify(input, null, 2);
}

/** Markdown drawn the way a note is. */
function Rendered({ text }: { text: string }) {
  const mount = useRef<HTMLDivElement>(null);
  useEffect(() => (mount.current ? renderMarkdown(mount.current, text) : undefined), [text]);
  return <div ref={mount} />;
}

/** The menu of one message of the conversation. */
function messageMenu(event: MenuEvent, text: string, answer = false): void {
  if ((event.target as Element).closest("button, a")) return;
  openMenu(event, "Message", [
    { id: "clipboard.copy", label: "Copy" },
    answer ? { id: "editor.insert", label: "Insert into note", disabled: !getEditor() || !app.get().active || app.get().view !== "note" } : null,
  ], { args: { text } });
}

/** An answer, rendered the way a note is. While it streams it is plain text. */
function Answer({ text, live }: { text: string; live: boolean }) {
  if (live) return <div className="ai-answer plain">{text}</div>;
  const menu = (e: MenuEvent) => messageMenu(e, text, true);
  return (
    <div className="ai-answer" tabIndex={0} onContextMenu={menu} onKeyDown={menu}>
      <Rendered text={text} />
      <div className="ai-actions">
        <button onClick={() => void runCommand("clipboard.copy", { text })}>Copy</button>
        {getEditor() && app.get().active && <button onClick={() => void runCommand("editor.insert", { text }).catch(() => {})}>Insert into note</button>}
      </div>
    </div>
  );
}

function Tool({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const asking = item.status === "asking";
  // A calendar change names its event by key: the event is read so the card can say what it is.
  const calendar = item.name.startsWith("calendar_");
  const [event, setEvent] = useState<CalEvent | null>(null);
  const key = calendar && typeof item.input.key === "string" ? item.input.key : null;
  useEffect(() => {
    if (key && asking) void runCalendar<{ event: CalEvent | null }>("calendar.event.get", { key }).then((r) => setEvent(r.event), () => undefined);
  }, [key, asking]);
  const said = calendar ? calendarDetail(item.name, item.input, event) : detail(item.name, item.input);
  return (
    <div className={`ai-tool ${item.status}`}>
      <button className="ai-tool-head" onClick={() => setOpen((o) => !o)}>
        <Mark step={item} />
        <span className="tree-name">{asking ? `Allow this? ${describe(item.name, item.input)}` : describe(item.name, item.input)}</span>
        {item.status === "failed" && <span className="ai-tool-note">not done</span>}
      </button>
      {(asking || open) && <pre className="ai-tool-detail">{asking || !item.result ? said : item.result}</pre>}
      {asking && (
        <Settle className="ai-ask">
          <button className="primary" onClick={() => answer(item.id, true)}>
            Allow
          </button>
          {!item.emails && (
            <button title="Allow this and every further change of the same kind for the rest of this chat" onClick={() => answerAll(item.id)}>
              Allow all like this
            </button>
          )}
          <button onClick={() => answer(item.id, false)}>Decline</button>
        </Settle>
      )}
    </div>
  );
}

type Step = Extract<Item, { kind: "tool" }>;

/** The small picture beside a step: the service's mark, or a dot for our own tools. */
function Mark({ step }: { step: Step }) {
  const from = service(step.name);
  // Lokus's own steps wear Lokus's mark, drawn in the text colour so it sits right in any theme.
  return from ? <Logo id={from.id} name={from.id} size={16} /> : <span className={`ai-own ${step.status}`} style={{ maskImage: `url(${lokusMark})`, WebkitMaskImage: `url(${lokusMark})` }} />;
}

/**
 * The work between a question and its answer, folded into one line: what it is doing now, or
 * once done, where it looked. Opening it shows every step and what each returned.
 */
function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const current = steps[steps.length - 1];
  const running = live && current.status === "running";
  const places = [...new Set(steps.map((s) => (service(s.name) ? titled(service(s.name)!.id) : "your notes")))];
  const failed = steps.filter((s) => s.status === "failed").length;
  const summary = running
    ? describe(current.name, current.input)
    : steps.every((s) => s.name.startsWith("helper_"))
      ? "Went back to its helpers"
    : `Looked in ${places.length > 1 ? `${places.slice(0, -1).join(", ")} and ${places[places.length - 1]}` : places[0]}`;
  return (
    <div className={`ai-steps${open ? " open" : ""}`}>
      <button className="ai-steps-head" onClick={() => setOpen((o) => !o)}>
        <span className="ai-steps-marks">
          {[...new Map(steps.map((s) => [service(s.name)?.id ?? "", s])).values()].slice(0, 4).map((s) => (
            <Mark key={s.id} step={running ? { ...s, status: "running" } : s} />
          ))}
        </span>
        <span className={`tree-name${running ? " ai-working" : ""}`}>{summary}</span>
        <small>
          {steps.length} {steps.length === 1 ? "step" : "steps"}
          {failed ? `, ${failed} not done` : ""}
        </small>
        <Icon name="chevron" size={12} />
      </button>
      {open && (
        <div className="ai-steps-list">
          {steps.map((step) => (
            <div key={step.id}>
              <button className="ai-step" onClick={() => setShown(shown === step.id ? null : step.id)}>
                <Mark step={step} />
                <span className="tree-name">{describe(step.name, step.input)}</span>
                {step.status === "failed" && <small>not done</small>}
              </button>
              {shown === step.id && <pre className="ai-tool-detail">{step.result || detail(step.name, step.input)}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A question the assistant asked: pick an answer, or type another. */
function Question({ item }: { item: Extract<Item, { kind: "question" }> }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [other, setOther] = useState("");
  if (item.answer) {
    return (
      <div className="ai-asked">
        <Rendered text={item.question} />
        <strong>{item.answer}</strong>
      </div>
    );
  }
  const choose = (option: string) => {
    if (!item.multiple) return reply(item.id, option);
    setPicked((p) => (p.includes(option) ? p.filter((o) => o !== option) : [...p, option]));
  };
  const send = () => reply(item.id, [...picked, other.trim()].filter(Boolean).join(", "));
  return (
    <div className="ai-question">
      <div className="ai-question-text">
        <Rendered text={item.question} />
      </div>
      {item.multiple && <small>Choose any that apply.</small>}
      <div className="ai-options">
        {item.options.map((option, i) => (
          <button key={option} className={picked.includes(option) ? "on" : ""} onClick={() => choose(option)}>
            <kbd>{item.multiple ? (picked.includes(option) ? "✓" : "") : i + 1}</kbd>
            <span>{option}</span>
          </button>
        ))}
        <input
          value={other}
          placeholder="Something else"
          aria-label="Your own answer"
          onChange={(e) => setOther(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (other.trim() || picked.length)) send();
          }}
        />
      </div>
      {(item.multiple || other.trim()) && (
        <div className="ai-ask">
          <button className="primary" disabled={!picked.length && !other.trim()} onClick={send}>
            Answer
          </button>
        </div>
      )}
    </div>
  );
}

const DAY = 86_400_000;
function when(at: number): string {
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "This week";
  return "Earlier";
}

/** Earlier conversations kept on this device: pick one to continue it. */
function Earlier() {
  const [kept, setKept] = useState<Kept[] | null>(null);
  const [query, setQuery] = useState("");
  const load = () => void keptChats().then(setKept);
  useEffect(load, []);
  const q = query.trim().toLowerCase();
  const shown = (kept ?? []).filter((c) => !q || c.title.toLowerCase().includes(q));
  return (
    <div className="ai ai-history">
      <button className="ai-history-back" onClick={() => chat.set({ history: false })}>
        <Icon name="left" size={14} />
        Back to the chat
      </button>
      <label className="ai-history-search">
        <Icon name="search" size={14} />
        <input autoFocus placeholder="Search conversations" value={query} spellCheck={false} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="ai-history-list">
        {kept !== null && shown.length === 0 && <p>{kept.length ? "Nothing matches." : "No conversations yet. They are kept on this computer only."}</p>}
        {shown.map((c, i) => (
          <div key={c.id}>
            {(i === 0 || when(shown[i - 1].updated) !== when(c.updated)) && <h4>{when(c.updated)}</h4>}
            <div className="ai-history-row">
              <button className="tree-name" onClick={() => void openChat(c.id)}>
                {c.title || "Untitled"}
              </button>
              <button className="ai-history-forget" title="Delete this conversation" onClick={() => void forgetChat(c.id).then(load)}>
                <Icon name="close" size={12} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Whether the assistant asks before it changes anything. "Asks first" shows each change with
 * Allow and Decline; "Auto" lets it carry on by itself. The choice is this person's, on this
 * computer, for every chat and workspace; it is not shared with a team.
 */
/** The saved mode, wherever it was changed: Settings, another window, a command. Null until read. */
function useAuto(): [boolean | null, (auto: boolean) => void] {
  const [auto, setAuto] = useState<boolean | null>(null);
  useEffect(() => {
    const read = () =>
      void aiSettings().then(
        (s) => setAuto(s.config.auto_approve),
        () => {},
      );
    read();
    return onAiSettings(read);
  }, []);
  return [auto, setAuto];
}

function Mode() {
  const [auto, setAuto] = useAuto();
  const [open, setOpen] = useState(false);
  const pill = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    // Closed from the keyboard, the menu hands the keyboard back to the pill it opened from.
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      close();
      pill.current?.focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  if (auto === null) return null;
  const choose = async (next: boolean) => {
    setOpen(false);
    pill.current?.focus();
    // What is saved decides, not what the pill last showed: choosing "Asks first" always leaves it asking.
    const { config } = await aiSettings();
    if (config.auto_approve === next) return setAuto(next);
    await changeAiConfig({ auto_approve: next });
    setAuto(next);
    notify(next ? "Auto: the assistant makes changes without asking" : "The assistant asks before each change");
  };
  // The pill only opens the two choices: letting the assistant work unasked takes a second, deliberate click.
  return (
    <div className="ai-mode-wrap" onMouseDown={(e) => e.stopPropagation()}>
      <button ref={pill} className={`ai-mode${auto ? " auto" : ""}`} aria-haspopup="menu" aria-expanded={open} title="How the assistant makes changes" onClick={() => setOpen((o) => !o)}>
        {auto ? "Auto" : "Asks first"}
        <Icon name="down" size={12} />
      </button>
      {open && (
        <div
          className="ai-mode-menu"
          role="menu"
          ref={(menu) => {
            if (menu && !menu.contains(document.activeElement)) menu.querySelector<HTMLElement>("[aria-checked=true]")?.focus();
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            const other = e.key === "ArrowDown" ? document.activeElement?.nextElementSibling : document.activeElement?.previousElementSibling;
            (other as HTMLElement | null)?.focus();
          }}
        >
          <button role="menuitemradio" aria-checked={!auto} onClick={() => void choose(false)}>
            <span>
              <b>Asks first</b>
              <small>You allow each change</small>
            </span>
            {!auto && <Icon name="check" size={14} />}
          </button>
          <button role="menuitemradio" aria-checked={auto} onClick={() => void choose(true)}>
            <span>
              <b>Auto</b>
              <small>Changes are made without asking</small>
            </span>
            {auto && <Icon name="check" size={14} />}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A file in the conversation: one the person attached, or one the assistant made. A picture
 * shows itself; anything else is a card with its name and kind. Clicking opens it in a tab.
 */
function FileCard({ path, onRemove, small }: { path: string; onRemove?: () => void; small?: boolean }) {
  const root = useStore(app, (s) => s.vault?.root);
  const picture = kindOf(path) === "image" && root;
  const menu = (e: MenuEvent) => fileMenu(e, path, onRemove ? "draft" : "row");
  return (
    <span className={`ai-file${picture ? " picture" : ""}${small ? " small" : ""}`} title={path}>
      <button className="ai-file-open" onClick={() => void openNote(path)} onContextMenu={menu} onKeyDown={menu}>
        {picture ? (
          <img src={vaultFileUrl(root, path)} alt={fileName(path)} />
        ) : (
          <>
            <span className={`ai-file-tile ${kindOf(path)}`}>
              <Icon name="file" size={14} />
            </span>
            <span className="ai-file-text">
              <strong>{fileName(path)}</strong>
              <small>{fileTag(path)}</small>
            </span>
          </>
        )}
      </button>
      {onRemove && (
        <button className="ai-file-remove" aria-label={`Remove ${fileName(path)}`} onClick={onRemove}>
          <Icon name="close" size={10} />
        </button>
      )}
    </span>
  );
}

/** The files a run of steps made, read from what the steps said they created. */
function made(steps: Step[]): string[] {
  return steps.flatMap((s) => ((s.name === "create_file" || s.name === "create_pdf") && s.status === "ok" && typeof s.input.path === "string" ? [s.input.path] : []));
}

/** Items as they are drawn: a run of finished or running steps becomes one block. */
type Block = { kind: "steps"; steps: Step[]; live: boolean } | { kind: "item"; item: Item } | { kind: "research"; card: Extract<Item, { kind: "research" }>; calls: string[]; changes: Step[]; live: boolean };

const CHANGES = new Set(["create_note", "edit_note", "move_note", "set_property", "record_task", "record_customer", "create_file", "create_pdf"]);

function blocks(items: Item[], busy: boolean): Block[] {
  const out: Block[] = [];
  // A research run is one card: its helpers sit inside it, and so does what it changed.
  let research: Extract<Block, { kind: "research" }> | null = null;
  items.forEach((item, i) => {
    if (item.kind === "user") research = null;
    if (item.kind === "research") {
      research = { kind: "research", card: item, calls: [], changes: [], live: busy && !items.slice(i + 1).some((x) => x.kind === "user") };
      out.push(research);
      return;
    }
    if (research && item.kind === "helpers") {
      research.calls.push(item.call);
      return;
    }
    if (research && research.card.stage === "changes" && item.kind === "tool" && item.status === "ok" && CHANGES.has(item.name) && String(item.input.path ?? "").startsWith("research/") === false) research.changes.push(item);
    if (item.kind === "tool" && item.status !== "asking") {
      const last = out[out.length - 1];
      if (last?.kind === "steps") last.steps.push(item);
      else out.push({ kind: "steps", steps: [item], live: false });
      if (busy && i === items.length - 1) out[out.length - 1] = { ...(out[out.length - 1] as Extract<Block, { kind: "steps" }>), live: true };
    } else out.push({ kind: "item", item });
  });
  return out;
}

const noteName = (path: string) => path.split("/").pop()!.replace(/\.md$/i, "");

function folders(entries: Entry[], out: Target[] = []): Target[] {
  for (const e of entries) {
    if (e.kind !== "folder") continue;
    out.push({ path: `${e.path}/`, name: `${e.name}/` });
    folders(e.children ?? [], out);
  }
  return out;
}

/** The `@word` being typed just before the caret, if there is one. */
function mentionAt(text: string, caret: number): { from: number; query: string } | null {
  const found = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  return found ? { from: caret - found[2].length - 1, query: found[2].toLowerCase() } : null;
}

/** The commands the chat box runs, by the word after the slash. They are ordinary commands: the palette runs them too. */
const slashCommands = (): Command[] => listCommands().filter((c) => c.slash);
/**
 * `/word rest` at the very start of the box, when the word is a command. Words after a command
 * that takes none make it a message: nothing typed is thrown away.
 */
function slashOf(text: string): { command: Command; rest: string } | null {
  const [, word, rest] =
    /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text.trim()) ?? [];
  const command =
    word && slashCommands().find((c) => c.slash === word.toLowerCase());
  return command && (command.takes || !rest)
    ? { command, rest: rest ?? "" }
    : null;
}

const PARTS: [string, string][] = [
  ["messages", "Messages"],
  ["summary", "Summary of earlier messages"],
  ["tool_results", "Tool results"],
  ["attached", "Attached notes and files"],
  ["briefing", "Workspace briefing"],
  ["instructions", "Assistant instructions"],
  ["tools", "Tools on offer"],
];
const count = (n: number) => n.toLocaleString("en-US");

/** How full the model's room is, in the provider's own count; "unknown" when it gave none. */
function meterText(usage: Usage | null): string {
  if (!usage) return "Context: new chat";
  if (!usage.used) return usage.pending ? "Compacted" : "Context unknown";
  if (!usage.limit) return `${count(usage.used)} tokens`;
  return `${Math.min(100, Math.round((usage.used / usage.limit) * 100))}% of context`;
}

/** What is using the room, so the person can see what to drop, and a way to make room. */
function ContextDetail({
  usage,
  busy,
  onClose,
}: {
  usage: Usage | null;
  busy: boolean;
  onClose: () => void;
}) {
  // A conversation kept before counts were recorded has none, and can still be compacted.
  const said = useStore(chat, (s) => s.items.length > 0);
  const parts = usage?.parts ?? {};
  const total = PARTS.reduce((n, [key]) => n + (parts[key] ?? 0), 0);
  const full = usage?.used && usage.limit ? usage.used / usage.limit : 0;
  return (
    <div
      className="ai-context-detail"
      role="dialog"
      aria-label="Context used"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="ai-context-head">
        <strong>{meterText(usage)}</strong>
        <button aria-label="Close" onClick={onClose}>
          <Icon name="close" size={12} />
        </button>
      </div>
      <p>
        {!usage
          ? "Nothing has been sent yet. The count appears after the first reply."
          : usage.pending
            ? "Compacted. The provider counts the shorter conversation on the next reply."
            : !usage.used
              ? `${usage.model || "This model"} did not report a token count${usage.limit ? `; its limit is ${count(usage.limit)} tokens` : ""}. Lokus will not guess one.`
              : usage.limit
                ? `${count(usage.used)} of ${count(usage.limit)} tokens, as counted by ${usage.model}.`
                : `${count(usage.used)} tokens, as counted by ${usage.model}. This model's limit is unknown.`}
      </p>
      {usage?.limit && usage.used > 0 && (
        <div className={`ai-context-bar${full >= 0.8 ? " high" : ""}`}>
          <span style={{ width: `${Math.min(100, full * 100)}%` }} />
        </div>
      )}
      {total > 0 && (
        <>
          <ul>
            {PARTS.filter(([key]) => key !== "summary" || parts.summary > 0)
              .sort((a, b) => (parts[b[0]] ?? 0) - (parts[a[0]] ?? 0))
              .map(([key, label]) => (
                <li key={key}>
                  <span>{label}</span>
                  <i>
                    <b
                      style={{ width: `${((parts[key] ?? 0) / total) * 100}%` }}
                    />
                  </i>
                  <em>{Math.round(((parts[key] ?? 0) / total) * 100)}%</em>
                </li>
              ))}
          </ul>
          <small>
            Shares are by length of text. Pictures are not counted in them.
          </small>
        </>
      )}
      <div className="ai-context-actions">
        <button
          disabled={busy || !said}
          onClick={() => {
            onClose();
            void compactChat();
          }}
        >
          Compact
        </button>
        <span>
          Or type <code>/compact</code> and say what to keep
        </span>
      </div>
    </div>
  );
}

const STARTERS = ["Summarise the open note", "What is still unfinished in this note?", "Which notes are related to this one?"];
/** Offered as well once a service is connected, since the question can then reach outside the notes. */
const WITH_SERVICES = "What needs my attention across my tools today?";

export function AiPanel() {
  const items = useStore(chat, (s) => s.items);
  const busy = useStore(chat, (s) => s.busy);
  const history = useStore(chat, (s) => s.history);
  const note = useStore(app, (s) => s.active);
  const composer = useStore(chat, (s) => s.draft);
  const { text: draft, mentions, files, importing } = useStore(composer, (s) => s);
  const setDraft = (text: string) => composer.set({ text });
  const tree = useStore(app, (s) => s.tree);
  /** The `@word` under the caret and which suggestion is highlighted; null when not picking. */
  const [picking, setPicking] = useState<{ from: number; query: string; at: number } | null>(null);
  useEffect(() => setPicking(null), [composer]);
  const usage = useStore(chat, (s) => s.usage);
  const detail = useStore(chat, (s) => s.detail);
  const compacting = useStore(chat, (s) => s.compacting);
  /** Which command is highlighted while `/word` is being typed; null once dismissed with Escape. */
  const [slashAt, setSlashAt] = useState<number | null>(0);
  const slashWord = /^\/([a-z0-9-]*)$/i.exec(draft)?.[1]?.toLowerCase();
  /** The user's skills, listed with the commands. Picking one writes `/name ` to be sent: the assistant follows it. */
  const [skills, setSkills] = useState<Command[]>([]);
  const slashing = slashWord !== undefined;
  useEffect(() => {
    if (!slashing) return;
    let live = true;
    void runCore<{ name: string; when: string }[]>("skills.list")
      .catch(() => [])
      .then((found) => {
        // A skill named like a command is not offered: typed after "/", that word is the command.
        const taken = new Set(slashCommands().map((c) => c.slash));
        if (live) setSkills(found.filter((s) => !taken.has(s.name)).map((s) => ({ id: `skill:${s.name}`, title: s.when, slash: s.name, takes: "what to apply it to", run: () => undefined })));
      });
    return () => {
      live = false;
    };
  }, [slashing]);
  const slashes =
    // With a file attached the text is a message (see `send`), so Enter sends it as the button does.
    slashWord === undefined || slashAt === null || files.length
      ? []
      : [...slashCommands(), ...skills].filter((c) => c.slash!.startsWith(slashWord));
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Things worth doing right now, read from the customers; offered before the first question. */
  const [nudges, setNudges] = useState<string[]>([]);
  const model = useModel();
  const [auto] = useAuto();
  const version = useStore(app, (s) => s.version);
  useEffect(() => {
    void loadCustomers("customers").then(
      (all: Customer[]) => {
        const waiting = all.filter((c) => threads(c.items).some((t) => t.waiting));
        const risky = all.filter((c) => tone(shown(c.props.health)) === "risk");
        const out: string[] = [];
        if (waiting.length) out.push(`Draft replies to the ${waiting.length} ${waiting.length === 1 ? "customer" : "customers"} waiting on us`);
        if (risky.length) out.push(`What should we do about ${risky[0].name}?`);
        if (all.length) out.push("Which customers need attention today?");
        setNudges(out.slice(0, 3));
      },
      () => setNudges([]),
    );
  }, [version]);
  /** The services the assistant can use right now. */
  const [services, setServices] = useState<string[]>([]);
  const settingsOpen = useStore(app, (s) => s.settings);
  const at = useStore(app, (s) => s.vault?.root ?? "");
  useEffect(() => {
    if (settingsOpen) return;
    // Each workspace has its own; one that answers for another workspace is not shown.
    setServices([]);
    void aiSettings().then(
      (s) => s.config.root === at && setServices([...s.config.mcp.filter((m) => m.enabled), ...s.plugin_servers].map((m) => m.name)),
      () => {},
    );
  }, [settingsOpen, at]);

  const summaries = items.filter((i) => i.kind === "summary").length;
  const was = useRef({ summaries, compacting });

  useLayoutEffect(() => {
    // After a compaction asked for by hand, show the summary rather than the end.
    const top = was.current.compacting && summaries > was.current.summaries;
    was.current = { summaries, compacting };
    scroll.current?.scrollTo({ top: top ? 0: scroll.current.scrollHeight });
  }, [items, compacting]);
  useEffect(() => input.current?.focus(), [items.length === 0]);
  // The box grows with what is typed, up to a few lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [draft]);

  const targets = useMemo<Target[]>(
    () => [...allFiles(tree).filter((p) => /\.md$/i.test(p)).map((path) => ({ path, name: noteName(path) })), ...folders(tree)],
    [tree],
  );
  const options = useMemo(() => {
    if (!picking) return [];
    const q = picking.query;
    const starts = targets.filter((t) => t.name.toLowerCase().startsWith(q));
    // A note matches on its own name, not on the folder it happens to sit in.
    const holds = targets.filter((t) => !t.name.toLowerCase().startsWith(q) && t.name.toLowerCase().includes(q));
    return [...starts, ...holds].slice(0, 8);
  }, [picking, targets]);

  const picker = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const take = (list: FileList | File[] | null | undefined) => {
    for (const file of Array.from(list ?? [])) void attachFile(file);
  };
  const send = () => {
    // While the assistant works, words alone can still be sent: it reads them at its next step.
    if ((!draft.trim() && !files.length) || importing || (busy && (files.length > 0 || !!slashOf(draft)))) return;
    // A command typed in the box is run, not sent. A slash that names no command is a message.
    const slash = files.length ? null : slashOf(draft);
    if (slash) {
      setDraft("");
      void runCommand(slash.command.id, { text: slash.rest });
      return;
    }
    void sendDraft();
    setPicking(null);
  };
  const track = (text: string, caret: number) => {
    const found = mentionAt(text, caret);
    setPicking(found ? { ...found, at: 0 } : null);
  };
  const choose = (target: Target) => {
    if (!picking) return;
    const el = input.current;
    const caret = el?.selectionStart ?? draft.length;
    const next = `${draft.slice(0, picking.from)}@${target.name} ${draft.slice(caret)}`;
    setDraft(next);
    composer.set((s) => ({ mentions: s.mentions.some((x) => x.path === target.path) ? s.mentions : [...s.mentions, target] }));
    setPicking(null);
    const place = picking.from + target.name.length + 2;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(place, place);
    });
  };
  const pick = (command: Command) => {
    // A command that takes words waits for them; the others run at once.
    if (command.takes) setDraft(`/${command.slash} `);
    else {
      setDraft("");
      void runCommand(command.id, {});
    }
    input.current?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashes.length && slashAt !== null) {
      const at = Math.min(slashAt, slashes.length - 1);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSlashAt(
          (at + (e.key === "ArrowDown" ? 1 : -1) + slashes.length) %
            slashes.length,
        );
        return;
      }
      if (
        (e.key === "Enter" || e.key === "Tab") &&
        !e.shiftKey &&
        !e.nativeEvent.isComposing
      ) {
        e.preventDefault();
        pick(slashes[at]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSlashAt(null);
        return;
      }
    }
    if (picking && options.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setPicking({ ...picking, at: (picking.at + step + options.length) % options.length });
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
        e.preventDefault();
        choose(options[picking.at]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setPicking(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  const last = items[items.length - 1];
  const waiting = busy && !(last?.kind === "assistant" && last.live) && !(last?.kind === "tool") && !(last?.kind === "question" && !last.answer);
  const openName = note ? noteName(note) : null;
  const pointed = mentions.filter((m) => draft.includes(`@${m.name}`));

  const compose = (
    <div
      className={`ai-compose${over ? " over" : ""}`}
      onClick={() => input.current?.focus()}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setOver(false);
        take(e.dataTransfer.files);
      }}
    >
      {files.length > 0 && (
        <div className="ai-files" onClick={(e) => e.stopPropagation()}>
          {files.map((path) => (
            <FileCard key={path} path={path} small onRemove={() => detach(path)} />
          ))}
        </div>
      )}
      {detail && (
        <ContextDetail
          usage={usage}
          busy={busy}
          onClose={() => chat.set({ detail: false })}
        />
      )}
      {slashes.length > 0 && (
        <div
          className="ai-mentions ai-slashes"
          role="listbox"
          aria-label="Commands"
          onMouseDown={(e) => e.preventDefault()}
        >
          {slashes.map((c, i) => (
            <button
              key={c.id}
              role="option"
              aria-selected={i === Math.min(slashAt ?? 0, slashes.length - 1)}
              className={
                i === Math.min(slashAt ?? 0, slashes.length - 1) ? "active" : ""
              }
              onMouseEnter={() => setSlashAt(i)}
              onClick={() => pick(c)}
            >
              <span className="ai-slash-word">
                /{c.slash}
                {c.takes && <small> [{c.takes}]</small>}
              </span>
              <small className="tree-name">
                {c.title
                  .replace(/^Assistant: /, "")
                  .replace(/^./, (x) => x.toUpperCase())}
              </small>
            </button>
          ))}
        </div>
      )}
      {picking && options.length > 0 && (
        <div className="ai-mentions" onMouseDown={(e) => e.preventDefault()}>
          {options.map((t, i) => (
            <button key={t.path} className={i === picking.at ? "active" : ""} onMouseEnter={() => setPicking({ ...picking, at: i })} onClick={() => choose(t)}>
              <Icon name={t.path.endsWith("/") ? "folder" : "note"} size={14} />
              <span className="tree-name">{t.name}</span>
              <small className="tree-name">{t.path.endsWith("/") ? t.path.slice(0, -t.name.length) : t.path.includes("/") ? t.path.slice(0, t.path.lastIndexOf("/")) : ""}</small>
            </button>
          ))}
        </div>
      )}
      {(openName || pointed.length > 0) && (
        <div className="ai-contexts">
          {openName && (
            <span className="ai-context" title="The open note is sent along with your question">
              <Icon name="note" size={12} />
              <span className="tree-name">{openName}</span>
            </span>
          )}
          {pointed
            .filter((m) => m.path !== note)
            .map((m) => (
              <span key={m.path} className="ai-context" title={m.path}>
                <Icon name={m.path.endsWith("/") ? "folder" : "note"} size={12} />
                <span className="tree-name">{m.name}</span>
              </span>
            ))}
        </div>
      )}
      <textarea
        ref={input}
        rows={1}
        value={draft}
        placeholder="Ask about your notes, @ to point at one, / for commands"
        onChange={(e) => {
          setDraft(e.target.value);
          setSlashAt(0);
          track(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={onKey}
        onClick={(e) => track(e.currentTarget.value, e.currentTarget.selectionStart)}
        onBlur={() => setPicking(null)}
        onPaste={(e) => {
          // A screenshot or a copied file is attached; copied words are pasted as words.
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          take(e.clipboardData.files);
        }}
      />
      <div className="ai-compose-row" onClick={(e) => e.stopPropagation()}>
        <button className="ai-attach" title="Attach a picture, a PDF or a CSV" aria-label="Attach a file" onClick={() => picker.current?.click()}>
          <Icon name="plus" size={15} />
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          accept="image/*,.pdf,.csv,.tsv,.txt,.json,.md"
          onChange={(e) => {
            take(e.target.files);
            e.target.value = "";
          }}
        />
        <ModelPicker />
        <Mode />
        <button className="ai-services" title={services.length ? `Connected: ${services.map(titled).join(", ")}` : "Connect the tools you use"} onClick={() => app.set({ settings: "connections" })}>
          {services.slice(0, 4).map((id) => (
            <Logo key={id} id={id} name={id} size={18} />
          ))}
          {services.length === 0 && (
            <>
              <Icon name="plug" size={13} />
              <span className="ai-services-word">Connect tools</span>
            </>
          )}
          {services.length > 4 && <small>+{services.length - 4}</small>}
        </button>
        {busy ? (
          <button className="ai-send" title="Stop" onClick={stop}>
            <Icon name="stop" size={11} />
          </button>
        ) : (
          <button className="ai-send" title={importing ? "Attaching files…" : "Send (Enter)"} onClick={send} disabled={!!importing || (!draft.trim() && !files.length)}>
            <Icon name="send" size={15} />
          </button>
        )}
      </div>
    <button
        className={`ai-meter${usage?.used && usage.limit && usage.used / usage.limit >= 0.8 ? " high" : ""}`}
        title="What is using the context"
        aria-expanded={detail}
        onClick={() => void runCommand("ai.context")}
      >
        {meterText(usage)}
      </button>
    </div>
  );

  if (history) return <Earlier />;

  // Before the first question the box sits in the middle with a few ways to start; after it, the
  // conversation takes the space and the box stays at the bottom.
  if (model.ready === false && items.length === 0) {
    return (
      <div className="ai ai-start">
        <h2>Turn the assistant on</h2>
        <p>It needs a model to think with. Connect one and it can read your notes and tools, and do the linking work for you.</p>
        <ConnectModel from="panel" onDone={model.recheck} />
      </div>
    );
  }
  if (items.length === 0) {
    // Never promise it asks while it is set not to.
    const asks = auto ? "changes notes without asking" : "asks before it changes anything";
    return (
      <div className="ai ai-start">
        <h2>What do you want to know?</h2>
        <p>
          {services.length
            ? `It can search your notes and ${services.map(titled).join(", ")}, and ${asks}.`
            : `It can search and read this vault, and ${asks}.`}
        </p>
        {compose}
        <div className="ai-starters">
          {[...nudges, ...(services.length ? [WITH_SERVICES] : []), ...(nudges.length ? [] : STARTERS)].slice(0, 5).map((text) => (
            <button
              key={text}
              onClick={() => {
                setDraft(text);
                input.current?.focus();
              }}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const show = (list: Item[], live: boolean)=>blocks(list, live).map((block, i) => {
          if (block.kind === "steps") {
            const files = made(block.steps);
            return (
              <div key={i} className="ai-steps-block">
                <Steps steps={block.steps} live={block.live} />
                {files.length > 0 && (
                  <div className="ai-made">
                    {files.map((path) => (
                      <FileCard key={path} path={path} />
                    ))}
                  </div>
                )}
              </div>
            );
          }
          if (block.kind === "research") return <ResearchCard key={i} card={block.card} calls={block.calls} live={block.live} changes={block.changes.map((s) => ({ text: describe(s.name, s.input), path: typeof s.input.path === "string" ? s.input.path : s.result?.match(/ is at (.+\.md)/)?.[1] }))} />;
          const item = block.item;
          if (item.kind === "research") return null;
          if (item.kind === "helpers") return <HelperBlock key={i} calls={[item.call]} live={live} />;
          return item.kind === "user" ? (
            <div key={i} className="ai-user-turn">
              {item.files && item.files.length > 0 && (
                <div className="ai-sent-files">
                  {item.files.map((path) => (
                    <FileCard key={path} path={path} small />
                  ))}
                </div>
              )}
              {item.text && <div className="ai-user" tabIndex={0} onContextMenu={(e) => messageMenu(e, item.text)} onKeyDown={(e) => messageMenu(e, item.text)}>{item.text}</div>}
            </div>
          ) : item.kind === "assistant" ? (
            // A reply that is only white space (some models send one before using a tool) is not shown.
            item.text.trim() ? <Answer key={i} text={item.text} live={item.live} /> : null
          ) : item.kind === "tool" ? (
            <Tool key={i} item={item} />
          ) : item.kind === "question" ? (
            <Question key={i} item={item} />
          ) : item.kind === "summary" ? (
        <details key={i} className="ai-notice ai-summary">
          <summary>
            {item.auto
              ? "Compacted automatically to make room"
              : item.note
                ? `Compacted, keeping: ${item.note}`
                : "Compacted"}{" "}
            · show the summary
          </summary>
          <div className="ai-answer plain">{item.text}</div>
        </details>
      ) : (
            <div key={i} className={`ai-notice${item.error ? " error" : ""}`}>
              <span>{item.text.replace(/^./, (c) => c.toUpperCase())}</span>
              {(item.code === "no_key" || item.code === "bad_key") && <button onClick={() => app.set({ settings: "assistant" })}>Open settings</button>}
            </div>
          );
        });
  /** Everything above the newest summary is folded away, still readable. */
  const cut = items.map((i) => i.kind).lastIndexOf("summary");

  return (
    <div className="ai">
      <div className="ai-scroll" ref={scroll}>
        {cut > 0 && (
          <details className="ai-earlier">
            <summary>Earlier, summarised</summary>
            <div className="ai-earlier-body">
              {show(items.slice(0, cut), false)}
            </div>
          </details>
        )}
        {show(items.slice(Math.max(cut, 0)), busy)}
        {waiting && ( <div className="ai-thinking">
            {compacting ? "Compacting…" : "Thinking…"}</div>
        )}
      </div>
      {compose}
    </div>
  );
}
