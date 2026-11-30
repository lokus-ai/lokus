/** @part-of ui.calendar */
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CalAccount, CalBlock, CalCalendar, CalEvent, CalGuest } from "../../bridge/calendar";
import { openWeb } from "../../bridge/updates";
import { formatKeys } from "../../shell/commands";
import { Icon, type IconName } from "../../shell/Icon";
import { Settle } from "../../shell/Settle";
import { pickMenu } from "./menu";
import { MiniMonth } from "./MiniMonth";
import { Pick } from "./Pick";
import { ZonePick } from "./ZonePick";
import { addDays, addMinutes, clock, DAY, dateOf, dayStart, instant, minuteOfDay, offsetName, repeatChoices, span, stamp, typedClock } from "./time";

export type Scope = "this" | "all";

interface Props {
  event: CalEvent;
  /** Not made yet: nothing has been sent anywhere. */
  draft: boolean;
  accounts: CalAccount[];
  calendars: CalCalendar[];
  zone: string;
  scope: Scope;
  onScope: (scope: Scope) => void;
  /** Change the event. What it hands back resolves to null when the change was refused. */
  onChange: (fields: Record<string, unknown>) => unknown;
  onCreate: () => void;
  /** The draft is on its way: it cannot be sent a second time. */
  sending: boolean;
  /** Try a refused change again. */
  onRetry: () => void;
  onSend: (notify: boolean) => void;
  onDiscard: () => void;
  /** Delete; `notify` is the answer once the panel has asked about the guests. */
  onDelete: (notify?: boolean) => void;
  /** Delete was asked for and the guests would be emailed: ask once. */
  deleting: boolean;
  onKeep: () => void;
  /** What to say before a meeting note is written into a folder that syncs to a team. */
  noteAsk: string | null;
  onReply: (answer: "yes" | "no" | "maybe") => void;
  /** A reply is on its way: the buttons wait for it. */
  /** My answer to the series as a whole; a date answered on its own keeps its own. */
  seriesReply: string | null;
  /** The notes as formatted text, read out of the provider's HTML or markdown in Rust. */
  /** How many changes have been refused so far: the fields go back to the event's own values on each. */
  refused: number;
  rich: CalBlock[];
  /** The notes as they are edited: Google's HTML as markdown. Absent until read, and for notes that are already plain. */
  source?: string;
  /** People to offer while a guest is typed: those met in the events kept here, and the team. */
  people: { email: string; name: string }[];
  onNote: (shared?: boolean) => void;
  onBlock: (account: string) => void;
  onClose: () => void;
  /** No room beside the week: the panel lies over it instead of squeezing it. */
  over: boolean;
  /** It was closed and is on its way out. */
  leaving?: boolean;
}

/** A text field that keeps what is typed until it is left, then hands it on once. `grow` wraps and is as tall as its text. */
/** The hours an event had before it was made all-day here (minutes into its day, minutes long), and the day that made it: switching back returns them.
 * They count only while the event is still that whole day: made timed again, or moved or made all-day elsewhere, they are dropped.
 * Kept in this window's own storage like the days shown and the zone, the last fifty, so they are still there after a restart. */
const HOURS = "lokus.calendar.hours";
const remembered = (): [string, number, number, string?][] => {
  try {
    return JSON.parse(localStorage.getItem(HOURS) ?? "[]") as [string, number, number, string?][];
  } catch {
    return [];
  }
};
export const hours = {
  get: (key: string, day: string): [number, number] | undefined => {
    const found = remembered().find((h) => h[0] === key && h[3] === day);
    return found && [found[1], found[2]];
  },
  set: (key: string, [from, length]: [number, number], day: string) => localStorage.setItem(HOURS, JSON.stringify([[key, from, length, day], ...remembered().filter((h) => h[0] !== key)].slice(0, 50))),
  delete: (key: string) => remembered().some((h) => h[0] === key) && localStorage.setItem(HOURS, JSON.stringify(remembered().filter((h) => h[0] !== key))),
};

/** For fields that hold an address or a time: no correction bubble over the suggestions, no capital put in. */
const PLAIN = { autoCorrect: "off", autoCapitalize: "off", autoComplete: "off", spellCheck: false } as const;

/** Counts the changes the provider or the rules refused. */
const Refused = createContext(0);

function Text({ value, placeholder, onCommit, onRest, className, focus, grow, label, tip, exact, lines, live, time }: { /** A time of day: only what a time is written with can be typed, and one that is no time is never kept. */ time?: boolean; exact?: boolean; /** A new event's field: kept as it is typed, so leaving the calendar mid-word loses nothing. */ live?: boolean; /** Notes: Enter is a new line; leaving the field or Mod-Enter keeps what was typed. */ lines?: boolean; onRest?: () => void; value: string; placeholder: string; onCommit: (v: string) => void; className?: string; focus?: boolean; grow?: boolean; label?: string; tip?: string }) {
  const [text, setText] = useState(value);
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // A change that was refused leaves the event as it was: the field shows that again, not what was typed.
  // Not the notes: they can be long, so what was typed stays in the field, to be copied or put right.
  const refused = useContext(Refused);
  const dropped = useRef(false);
  /** What a live field held when it was entered: Escape goes back to it. */
  const began = useRef(value);
  useEffect(() => setText(value), [value, lines ? 0 : refused]);
  useEffect(() => {
    if (focus) field.current?.focus();
  }, [focus]);
  useLayoutEffect(() => {
    const el = field.current;
    if (!grow || !el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [grow, text]);
  const props = {
    ref: field,
    className,
    value: text,
    placeholder,
    "aria-label": label ?? placeholder,
    title: tip,
    // Said again only when the field does not show all of it.
    "data-cut": tip ? "" : undefined,
    onFocus: () => void (began.current = value),
    // A time takes digits, ":" and "am"/"pm" (on either clock: "1:30 PM" on a 24-hour one is 13:30), in the order a time has them and no longer than a time is. A key or a paste that would make it anything else is refused whole: nothing is picked out of it, so what is kept is never something other than what was typed.
    onChange: (e: { target: { value: string } }) => {
      const typed = time ? e.target.value.trimStart() : e.target.value;
      if (time && !/^\d{0,2}:?\d{0,2} ?([ap]m?)?$/i.test(typed)) return;
      setText(typed);
      if (live) onCommit(typed);
    },
    // Left as it was, nothing is handed on: an untouched field writes nothing.
    onBlur: () => {
      // What is no time ("2:3", "99:99") is given up: the field shows the time it had, and nothing is changed or sent.
      if (time) return void (text !== value && !dropped.current && typedClock(text) !== null && onCommit(text), setText(value), (dropped.current = false));
      if (text !== value && !dropped.current) onCommit(text);
      else onRest?.();
      dropped.current = false;
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey && !(lines && !e.metaKey && !e.ctrlKey)) (e.preventDefault(), (e.target as HTMLElement).blur());
      // Escape gives up what was typed in this field and nothing more; pressed again, with no field open, it closes the event.
      if (e.key === "Escape") (e.preventDefault(), (dropped.current = true), setText(live ? began.current : value), live && onCommit(began.current), (e.target as HTMLElement).blur());
    },
    // A time or an address is not prose: the system does not correct or capitalise it.
    ...(exact && PLAIN),
  };
  return grow ? <textarea rows={1} {...props} /> : <input {...props} />;
}

/** One property of the event: its icon, then what it is. */
/** One row of the panel. `side`: what its tooltips say stands beside it, not over the row below. */
function Row({ icon, children, top, side }: { icon?: IconName; children: React.ReactNode; top?: boolean; side?: boolean }) {
  return (
    <div className={`cal-row${top ? " top" : ""}`} data-side={side ? "" : undefined}>
      <span className="cal-row-icon">{icon && <Icon name={icon} size={16} />}</span>
      {children}
    </div>
  );
}

/** An event's notes, drawn from the blocks Rust made of them: only these elements exist, so nothing in a description can run or load. */
function Rich({ blocks, onEdit }: { blocks: CalBlock[]; onEdit?: () => void }) {
  return (
    <div
      className={`cal-rich${onEdit ? " editable" : ""}`}
      title={onEdit ? "Click to edit the notes" : undefined}
      tabIndex={onEdit ? 0 : undefined}
      onClick={(ev) => onEdit && !(ev.target as HTMLElement).closest("a") && !window.getSelection()?.toString() && onEdit()}
      onKeyDown={(ev) => onEdit && ev.key === "Enter" && ev.target === ev.currentTarget && (ev.preventDefault(), onEdit())}
    >
      {blocks.map((b, i) => {
        const runs = b.runs.map((r, j) => {
          let out: React.ReactNode = r.text;
          if (r.code) out = <code>{out}</code>;
          if (r.bold) out = <b>{out}</b>;
          if (r.italic) out = <i>{out}</i>;
          if (r.underline) out = <u>{out}</u>;
          if (r.strike) out = <s>{out}</s>;
          return r.href ? (
            <a key={j} href={r.href} title={r.href} onClick={(ev) => (ev.preventDefault(), openWeb(r.href!))}>
              {out}
            </a>
          ) : (
            <span key={j}>{out}</span>
          );
        });
        const list = b.kind === "bullet" || b.kind === "number";
        return (
          <div key={i} className={`cal-rich-${b.kind}`} style={list ? { marginLeft: (b.depth ?? 0) * 16 } : undefined}>
            {list && <span className="cal-rich-mark">{b.kind === "bullet" ? "•" : `${b.number}.`}</span>}
            <span>{runs}</span>
          </div>
        );
      })}
    </div>
  );
}

const REPLY: Record<string, string> = {
  accepted: "Going",
  declined: "Not going",
  tentative: "Maybe",
  needsAction: "No answer yet",
};
const LABEL: Record<string, string> = {
  title: "title",
  time: "time",
  location: "place",
  description: "notes",
  guests: "guests",
  meeting: "meeting link",
  repeat: "repeat",
};
const HUES = ["#4f7cff", "#b266d9", "#e2674a", "#3aa675", "#d9a400", "#2a9d9d"];
const hue = (text: string) => HUES[[...text].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length];
const initial = (g: { name: string; email: string }) => (g.name || g.email).trim().charAt(0).toUpperCase();

/** The event on the right: every part is edited where it stands. */
export function EventPanel(p: Props) {
  return (
    <Refused.Provider value={p.refused}>
      <Fields {...p} />
    </Refused.Provider>
  );
}

function Fields(p: Props) {
  const e = p.event;
  const account = p.accounts.find((a) => a.id === e.account);
  const calendar = p.calendars.find((c) => c.account === e.account && c.id === e.calendar);
  const meetingName = account?.provider === "microsoft" ? "Teams meeting" : "Google Meet";
  const can = e.mine;
  const repeating = !!(e.series || e.repeat) && !p.draft;
  const others = p.accounts.filter((a) => a.id !== e.account);
  const [guest, setGuest] = useState("");
  const [dating, setDating] = useState(false);
  /** The notes are shown formatted until they are clicked; then their own text is edited, and left untouched it is not sent anywhere. */
  const [writing, setWriting] = useState(false);
  useEffect(() => setWriting(false), [e.key]);
  /** A guest may invite more people when the organiser's event allows it. */
  const invites = can || e.guests_can_invite;
  const told = e.guests.filter((g) => g.email !== account?.email).length;
  const guests = (next: CalGuest[]) =>
    p.onChange({
      guests: next.map((g) => ({
        email: g.email,
        name: g.name,
        optional: g.optional,
      })),
    });
  /** While a guest is typed: who it could be, at most five, the one the arrows are on. */
  const [offer, setOffer] = useState(0);
  const typed = guest.trim().toLowerCase();
  const offers = typed ? p.people.filter((x) => !e.guests.some((g) => g.email.toLowerCase() === x.email) && `${x.name} ${x.email}`.toLowerCase().includes(typed)).slice(0, 5) : [];
  /** An arrow key chose a suggestion: Enter then takes it even over a whole typed address. */
  const [picked, setPicked] = useState(false);
  const [copied, setCopied] = useState("");
  const copy = (email: string) =>
    void navigator.clipboard.writeText(email).then(
      () => (setCopied(email), window.setTimeout(() => setCopied(""), 1200)),
      () => undefined,
    );
  /** The organiser of someone else's event heads the list even when the provider leaves them off it. */
  const listed: CalGuest[] = can || !e.organizer || e.guests.some((g) => g.email.toLowerCase() === e.organizer.toLowerCase()) ? e.guests : [{ email: e.organizer, name: "", optional: false, reply: "" }, ...e.guests];
  const me = account?.email.toLowerCase();
  const mineAt = listed.findIndex((g) => g.email.toLowerCase() === me);
  const answers = !can && (
    <div className="cal-reply" role="group" aria-label="Going?">
      {(["yes", "no", "maybe"] as const).map((answer) => {
        const on = (p.scope === "all" && p.seriesReply ? p.seriesReply : e.reply) === { yes: "accepted", no: "declined", maybe: "tentative" }[answer];
        return (
          <button key={answer} className={`${answer}${on ? " active" : ""}`} aria-pressed={on} title={`${{ yes: "Going", no: "Not going", maybe: "Maybe" }[answer]} (${answer[0].toUpperCase()})`} onClick={() => p.onReply(answer)}>
            {answer[0].toUpperCase() + answer.slice(1)}
          </button>
        );
      })}
    </div>
  );
  // The row below slides under the pointer when a guest is removed: a second click within half a second removes nobody.
  const removedAt = useRef(0);
  // Escape in "Add guest" gives up what was typed: the blur that follows adds nobody.
  const givenUp = useRef(false);
  const addGuest = (picked?: string) => {
    const email = (picked ?? guest).trim().toLowerCase();
    setGuest("");
    setOffer(0);
    if (!email.includes("@") || e.guests.some((g) => g.email === email)) return;
    guests([...e.guests, { email, name: "", optional: false, reply: "needsAction" }]);
  };
  // The send block keeps its place for a moment after sending: a second click of the same hand lands on it, not on what was below.
  const pend = (e.pending || e.unsent) && !p.draft;
  const before = useRef({ key: e.key, pend, until: 0, height: 0 });
  const [, again] = useState(0);
  if (before.current.key !== e.key) before.current = { key: e.key, pend, until: 0, height: 0 };
  else if (before.current.pend && !pend) before.current.until = Date.now() + 1500;
  before.current.pend = pend;
  // ...and for as long as the pointer rests on it.
  const [over, setOver] = useState(false);
  const justSent = !pend && before.current.until > 0 && (over || Date.now() < before.current.until);
  if (pend || !justSent) before.current.until = 0;
  useEffect(() => setOver(false), [e.key]);
  // The block gone, the pointer is no longer on it: no leave is told for what is not there.
  useEffect(() => void (!pend && !justSent && setOver(false)), [pend, justSent]);
  useEffect(() => {
    if (!justSent) return;
    const done = window.setTimeout(() => again((n) => n + 1), before.current.until - Date.now() + 20);
    return () => window.clearTimeout(done);
  }, [justSent]);
  const [start, end] = [Date.parse(e.start), Date.parse(e.end)];
  /** A typed time: the start keeps the length; an end before the start is the next day's. */
  const time = (which: "start" | "end", typed: string) => {
    const minutes = typedClock(typed);
    if (minutes === null) return;
    if (which === "start") {
      const at = addMinutes(dayStart(start, p.zone), minutes, p.zone);
      return at !== start && p.onChange({ start: stamp(at), end: stamp(at + end - start) });
    }
    // An event longer than a day keeps its last day; a shorter one ends on the start's day or the next.
    let at = addMinutes(dayStart(end - start > DAY ? end - 1 : start, p.zone), minutes, p.zone);
    if (at <= start) at = addDays(at, 1, p.zone);
    if (at !== end) p.onChange({ end: stamp(at) });
  };
  /** To a whole day and back: the day it is on stays; back, it has the hours it had before, or half an hour at nine. */
  const allDay = () => {
    if (e.all_day) {
      const day = dateOf(instant(start + DAY / 2, p.zone), p.zone);
      const [from, length] = hours.get(e.key, day) ?? [9 * 60, 30];
      hours.delete(e.key);
      // The same clock time on its date, whatever the clocks do that day.
      const at = instant(Date.parse(`${day}T00:00:00Z`) + from * 60_000, p.zone);
      return p.onChange({
        all_day: false,
        start: stamp(at),
        end: stamp(at + length * 60_000),
      });
    }
    hours.set(e.key, [minuteOfDay(start, p.zone), Math.round((end - start) / 60_000)], dateOf(start, p.zone));
    const first = Date.parse(`${dateOf(start, p.zone)}T00:00:00Z`);
    const last = Date.parse(`${dateOf(Math.max(start, end - 1), p.zone)}T00:00:00Z`);
    p.onChange({ all_day: true, start: stamp(first), end: stamp(last + DAY) });
  };
  const date = (day: number) => {
    setDating(false);
    // A whole-day event is kept as midnight UTC of its date, whatever the zone.
    const at = e.all_day ? Date.parse(`${dateOf(day + DAY / 2, p.zone)}T00:00:00Z`) : addMinutes(day, minuteOfDay(start, p.zone), p.zone);
    if (at !== start) p.onChange({ start: stamp(at), end: stamp(at + end - start) });
  };
  const dayName = (at: number) =>
    new Date(at).toLocaleDateString([], {
      timeZone: e.all_day ? "UTC" : p.zone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    });
  // A whole-day event over several days names its first and last day.
  const dateName = e.all_day && end - start > DAY ? `${dayName(start)} → ${dayName(end - DAY)}` : !e.all_day && dateOf(start, p.zone) !== dateOf(end - 1, p.zone) ? `${dayName(start)} → ${dayName(end - 1)}` : dayName(start);
  // An event with no zone of its own (or plain UTC, as providers hand them over) is in the zone the week is shown in.
  const own = e.zone && e.zone !== "UTC" && offsetName(e.zone, Date.parse(e.start)) !== offsetName(p.zone, Date.parse(e.start));
  const zoneOf = own ? e.zone : p.zone;
  const zoneName = (z: string, at: number) => `${offsetName(z, at)} ${z.split("/").pop()!.replace(/_/g, " ")}`;
  /** A calendar with its account; a calendar named after its account (Google's main one) is said once. */
  const named = (name?: string, of?: CalAccount) => (!name || name === of?.email || name === of?.name ? (of?.email ?? "") : `${name} · ${of?.email ?? ""}`);
  const calendarName = named(calendar?.name, account);
  const repeatName = e.series && !e.repeat ? "Part of a repeating event" : (repeatChoices(e.repeat).find(([rule]) => rule === (e.repeat ?? ""))?.[1] ?? "");

  return (
    <aside className={`cal-panel${p.over ? " over" : ""}${p.leaving ? " leaving" : ""}`} inert={p.leaving || undefined} aria-label={p.draft ? "New event" : "Event"}>
      <header className="cal-panel-bar">
        <b>{p.draft ? "New event" : "Event"}</b>
        <button className="cal-icon" title={`Close (${formatKeys("Escape")})`} onClick={p.onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>

      <div className="cal-panel-body">
        {can ? (
          <Text grow live={p.draft} className="cal-title" value={e.title} placeholder="Title" tip={e.title || undefined} focus={p.draft} onCommit={(title) => p.onChange({ title })} />
        ) : (
          <h2 className="cal-title" title={e.title || undefined} data-cut="">
            {e.title || "(No title)"}
          </h2>
        )}
        {repeating && (
          <div className="segmented cal-scope" title="What a change, a reply or a delete applies to">
            <button className={p.scope === "this" ? "active" : ""} onClick={() => p.onScope("this")}>
              This event
            </button>
            <button className={p.scope === "all" ? "active" : ""} onClick={() => p.onScope("all")}>
              All events
            </button>
          </div>
        )}

        <section className="cal-group">
          <Row icon="clock">
            {e.all_day ? (
              <span className="cal-value">{end - start > DAY ? `All day · ${span(e.start, e.end)}` : "All day"}</span>
            ) : can ? (
              <span className="cal-times">
                <Text key={`s${e.start}${p.zone}`} exact time className="cal-time" label="Starts" value={clock(e.start, p.zone)} placeholder="Start" onCommit={(v) => time("start", v)} />
                <Icon name="right" size={14} />
                <Text key={`e${e.end}${p.zone}`} exact time className="cal-time" label="Ends" value={clock(e.end, p.zone)} placeholder="End" onCommit={(v) => time("end", v)} />
                <small>{span(e.start, e.end)}</small>
              </span>
            ) : (
              <span className="cal-times">
                <span className="cal-value">{clock(e.start, p.zone)}</span>
                <Icon name="right" size={14} />
                <span className="cal-value">{clock(e.end, p.zone)}</span>
                <small>{span(e.start, e.end)}</small>
              </span>
            )}
          </Row>
          <Row>
            {can ? (
              <button className="cal-pick" aria-expanded={dating} title="Change the day" onClick={() => setDating(!dating)}>
                <span>{dateName}</span>
              </button>
            ) : (
              <span className="cal-value">{dateName}</span>
            )}
          </Row>
          {can && (
            <Row>
              <button className="cal-switch" role="switch" aria-checked={e.all_day} title="The event takes the whole day" onClick={allDay}>
                <i />
                <span>All day</span>
              </button>
            </Row>
          )}
          {dating && (
            <div className="cal-date">
              <MiniMonth zone={p.zone} shown={[]} picked={dayStart(e.all_day ? instant(start + DAY / 2, p.zone) : start, p.zone)} onPick={date} />
            </div>
          )}
          {!e.all_day && (
            <Row icon="globe" side>
              {can ? (
                <ZonePick value={zoneOf} label={zoneName(zoneOf, start)} at={start} title={own ? `Made in ${e.zone.replace(/_/g, " ")}; the times above are in ${p.zone.replace(/_/g, " ")}` : "The event's time zone"} onChange={(zone) => p.onChange({ zone })} />
              ) : (
                <span className="cal-value" title="The event's time zone">
                  {zoneName(zoneOf, start)}
                </span>
              )}
            </Row>
          )}
          <Row icon="repeat">
            {can ? (
              <Pick value={e.repeat ?? ""} disabled={!!e.series && p.scope === "this"} label={repeatName} title="How it repeats" options={repeatChoices(e.repeat).map(([rule, name]) => [rule, name])} onChange={(repeat) => p.onChange({ repeat })} />
            ) : (
              <span className={`cal-value${repeating ? "" : " muted"}`}>{repeatName}</span>
            )}
          </Row>
        </section>

        <section className="cal-group">
          {mineAt < 0 && answers}
          {listed.map((g, at) => {
            const organizer = !!e.organizer && g.email.toLowerCase() === e.organizer.toLowerCase();
            const under = [organizer && "Organizer", g.optional && "Optional", g.name && g.email].filter(Boolean).join(" · ");
            return (
              <Fragment key={g.email}>
                <div className="cal-guest" tabIndex={0}>
                  <span className="cal-avatar" style={{ "--c": hue(g.email) } as React.CSSProperties}>
                    {initial(g)}
                    {g.reply && g.reply !== "needsAction" && (
                      <i className={`cal-answer ${g.reply}`} role="img" aria-label={REPLY[g.reply] ?? g.reply}>
                        {g.reply === "accepted" ? <Icon name="check" size={8} /> : g.reply === "declined" ? <Icon name="close" size={8} /> : g.reply === "tentative" ? "?" : null}
                      </i>
                    )}
                  </span>
                  <span className="cal-guest-name">
                    {/* The row says it all; a line too long for it is said whole over itself, never over another guest. */}
                    <span data-cut data-side="in" title={g.name || g.email}>{g.name || g.email}</span>
                    {under && <small data-cut data-side="in" title={under}>{under}</small>}
                  </span>
                  {g.reply && g.reply !== "needsAction" && <small className="cal-guest-reply">{REPLY[g.reply] ?? g.reply}</small>}
                  {can && !organizer && (
                    <button className="link" onClick={() => guests(e.guests.map((x) => (x.email === g.email ? { ...x, optional: !x.optional } : x)))}>
                      {g.optional ? "Required" : "Optional"}
                    </button>
                  )}
                  <button className="cal-icon" title={copied === g.email ? "Copied" : `Copy ${g.email}`} aria-label={`Copy ${g.email}`} onClick={() => copy(g.email)}>
                    <Icon name={copied === g.email ? "check" : "copy"} size={12} />
                  </button>
                  {(can || e.added.includes(g.email)) && (
                    <button className="cal-icon" title="Remove guest" onClick={() => Date.now() - removedAt.current > 500 && ((removedAt.current = Date.now()), guests(e.guests.filter((x) => x.email !== g.email)))}>
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </div>
                {at === mineAt && answers}
              </Fragment>
            );
          })}
          {invites ? (
            <div className="cal-row cal-adding">
              <span className="cal-row-icon">
                <Icon name="person" size={16} />
              </span>
              <input
                className="cal-add"
                value={guest}
                placeholder={e.guests.length ? "Add guest" : "Guests"}
                aria-label="Add guest by name or email"
                role="combobox"
                {...PLAIN}
                aria-expanded={offers.length > 0}
                aria-autocomplete="list"
                onChange={(ev) => (setGuest(ev.target.value), setOffer(0), setPicked(false))}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter") addGuest(/^\S+@\S+\.\S+$/.test(guest.trim()) && !picked ? undefined : offers[offer]?.email);
                  else if (offers.length && (ev.key === "ArrowDown" || ev.key === "ArrowUp")) (ev.preventDefault(), setPicked(true), setOffer((offer + (ev.key === "ArrowDown" ? 1 : offers.length - 1)) % offers.length));
                  else if (ev.key === "Escape") (ev.preventDefault(), (givenUp.current = true), ev.currentTarget.blur());
                }}
                onBlur={() => (givenUp.current ? ((givenUp.current = false), setGuest("")) : addGuest())}
              />
              {offers.length > 0 && (
                <div className="cal-offers" role="listbox">
                  {offers.map((x, i) => (
                    // Taken on the press, before the field's blur reads what was typed.
                    <button key={x.email} role="option" aria-selected={i === offer} className={i === offer ? "on" : ""} onPointerDown={(ev) => (ev.preventDefault(), addGuest(x.email))} onPointerEnter={() => setOffer(i)}>
                      <span className="cal-avatar" style={{ "--c": hue(x.email) } as React.CSSProperties}>
                        {initial(x)}
                      </span>
                      <span className="cal-guest-name">
                        <span>{x.name || x.email}</span>
                        {x.name && <small>{x.email}</small>}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <Row icon="person">
              <span className="cal-value muted" title="The organiser has not allowed guests to invite others">
                Only the organiser can add guests
              </span>
            </Row>
          )}
        </section>

        <section className="cal-group">
          <Row icon="video">
            {e.meeting ? (
              <>
                <button className="cal-pick join" title={e.meeting.url} onClick={() => openWeb(e.meeting!.url)}>
                  <span>Join {e.meeting.kind === "teams" ? "Teams meeting" : "Google Meet"}</span>
                </button>
                {can && (
                  <button className="cal-icon" title="Remove the meeting link" onClick={() => p.onChange({ meeting: false })}>
                    <Icon name="close" size={12} />
                  </button>
                )}
              </>
            ) : e.want_meeting ? (
              <>
                <span className="cal-value muted" title={`A ${meetingName} link is added when the event is sent`}>
                  {account?.provider === "microsoft" ? "Teams" : "Meet"} link on send
                </span>
                <button className="cal-icon" title="Do not add a meeting link" onClick={() => p.onChange({ meeting: false })}>
                  <Icon name="close" size={12} />
                </button>
              </>
            ) : can ? (
              <button className="cal-pick muted" title={`Add a ${meetingName} link`} onClick={() => p.onChange({ meeting: true })}>
                <span>{meetingName}</span>
              </button>
            ) : (
              <span className="cal-value muted">No meeting link</span>
            )}
          </Row>
          <Row icon="place" top>
            {can ? <Text grow live={p.draft} value={e.location} placeholder="Location" onCommit={(location) => p.onChange({ location })} /> : e.location ? <span className="cal-value wrap">{e.location}</span> : <span className="cal-value muted">No location</span>}
          </Row>
          {
            <Row icon="text" top side>
              {can && (writing || !e.description || p.draft) ? (
                <Text key={p.draft ? "d" : writing ? "w" : "e"} grow lines live={p.draft} focus={writing} onRest={() => setWriting(false)} value={p.source ?? e.description} placeholder="Description" onCommit={(description) => void Promise.resolve(p.onChange({ description })).then((taken) => taken !== null && setWriting(false))} />
              ) : p.rich.length ? (
                <Rich blocks={p.rich} onEdit={can ? () => setWriting(true) : undefined} />
              ) : (
                // Until Rust has read them (or when nothing in them is words), the notes as they are.
                <span
                  className={`cal-value ${e.description ? "wrap" : "muted"}`}
                  {...(can && { role: "button", tabIndex: 0, onClick: () => setWriting(true), onKeyDown: (ev: React.KeyboardEvent) => ev.key === "Enter" && (ev.preventDefault(), setWriting(true)) })}
                >
                  {e.description || "No description"}
                </span>
              )}
            </Row>
          }
        </section>

        <section className="cal-group">
          <div className="cal-row">
            <span className="cal-row-icon">
              <i className="cal-dot" style={{ background: calendar?.color }} />
            </span>
            {p.draft ? (
              <Pick
                value={`${e.account}|${e.calendar}`}
                outlined
                label={calendarName}
                title="The calendar it is made on"
                swatches={Object.fromEntries(p.calendars.map((c) => [`${c.account}|${c.id}`, c.color]))}
                options={p.calendars.map((c) => [`${c.account}|${c.id}`, named(c.name, p.accounts.find((a) => a.id === c.account))])}
                onChange={(v) =>
                  p.onChange({
                    account: v.split("|")[0],
                    calendar: v.split("|")[1],
                  })
                }
              />
            ) : (
              <span className="cal-value" title={`On the calendar ${calendarName}`}>
                {calendarName}
              </span>
            )}
          </div>
          {!p.draft && (
            <Row icon="note">
              <button className="cal-pick" onClick={() => p.onNote()}>
                <span>{e.note ? "Open meeting note" : "Meeting note"}</span>
                <kbd>O</kbd>
              </button>
            </Row>
          )}
          {p.noteAsk && (
            <div className="cal-ask">
              <small>{p.noteAsk}</small>
              <Settle>
                <button className="link" onClick={() => p.onNote(true)}>
                  Write the note
                </button>
              </Settle>
            </div>
          )}
          {!p.draft && others.length > 0 && (
            <Row icon="hide">
              <Pick actions value="" label="Block this time on…" title="Block this time as Busy on another of your calendars" options={others.map((a) => [a.id, a.email])} onChange={(v) => p.onBlock(v)} />
            </Row>
          )}
        </section>
      </div>

      {(e.error || e.queued) && (
        // What is waiting or was refused sits under the rows, in a strip of its own: no row moves and none is covered.
        <div className="cal-foot">
          {e.error && (
            <div className="cal-refused" role="alert">
              <small>{/[.!?]$/.test(e.error) && e.error.length < 90 && !/[{}<>]/.test(e.error) ? e.error : "The provider did not accept this change."}</small>
              <div>
                <button className="cal-button" onClick={p.onRetry}>
                  Retry
                </button>
                <button className="link" onClick={p.onDiscard}>
                  Discard
                </button>
              </div>
            </div>
          )}
          {e.queued && !e.error && <p className="cal-waiting">Waiting to be sent to {account?.provider === "microsoft" ? "Microsoft 365" : "Google Calendar"}.</p>}
        </div>
      )}
      {/* What waits to be sent sits under the rows, not among them: it comes and goes and no row moves. */}
      {(pend || justSent) && (
        <div className="cal-pending" role="status" ref={(el) => void (el && pend && (before.current.height = el.offsetHeight))} style={justSent ? { minHeight: before.current.height } : undefined} onPointerEnter={() => setOver(true)} onPointerLeave={() => setOver(false)}>
          <small>{justSent ? (e.queued ? "Goes out when you are back online." : "") : e.unsent ? "Invitation not sent. Guests have not been told." : `Pending changes: ${e.changes.map((c) => LABEL[c] ?? c).join(", ")}. Guests have not been told.`}</small>
          <Settle className="cal-split">
            <button className="primary" disabled={justSent} onClick={() => p.onSend(true)}>
              {e.unsent ? "Send invite" : "Send update"} <kbd>{formatKeys("Mod-Enter")}</kbd>
            </button>
            <button
              className="primary"
              title="Other ways to finish"
              aria-label="Other ways to finish"
              aria-haspopup="menu"
              disabled={justSent}
              onClick={(ev) =>
                pickMenu(ev.currentTarget, "Pending changes", [["quiet", e.unsent ? "Save without email" : "Update without email"], null, ["discard", e.unsent ? "Discard invitation" : "Discard changes"]], null, (id) => (id === "quiet" ? p.onSend(false) : p.onDiscard()))
              }
            >
              <Icon name="down" size={14} />
            </button>
          </Settle>
        </div>
      )}

      {p.draft ? (
        <footer>
          <button className="primary" disabled={p.sending} aria-busy={p.sending} onClick={p.onCreate}>
            {p.sending ? "Sending…" : e.guests.length ? "Send invite" : "Create"} <kbd>{formatKeys("Mod-Enter")}</kbd>
          </button>
          <button className="cal-button" onClick={p.onDiscard}>
            Discard
          </button>
        </footer>
      ) : (
        can && (
          <>
            {p.deleting && (
              <div className="cal-ask danger" role="alertdialog" aria-label="Delete this event">
                <b>
                  Delete and tell {told > 0 ? `${told} ` : "the "}
                  {told === 1 ? "guest" : "guests"}?
                </b>
                <small>{p.scope === "all" && repeating ? "Every event of the series is cancelled, and the guests are emailed." : "The guests are emailed that it is cancelled."}</small>
                <Settle>
                  <button className="primary danger" autoFocus onClick={() => p.onDelete(true)}>
                    Delete and tell {told === 1 ? "guest" : "guests"}
                  </button>
                  {/* Microsoft always emails a cancellation, so the quiet choice is not offered there. */}
                  {account?.provider !== "microsoft" && (
                    <button className="link" onClick={() => p.onDelete(false)}>
                      Delete without email
                    </button>
                  )}
                  <button className="link" onClick={p.onKeep}>
                    Keep
                  </button>
                </Settle>
              </div>
            )}
            {/* Delete stays where it was while the question is asked above it: no choice lands under the pointer that pressed it. */}
            <footer>
              <button className="cal-button danger" disabled={p.deleting} onClick={() => p.onDelete()}>
                Delete <kbd>⌫</kbd>
              </button>
            </footer>
          </>
        )
      )}
    </aside>
  );
}
