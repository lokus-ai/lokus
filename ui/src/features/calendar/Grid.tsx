/** @part-of ui.calendar */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { runCalendar, type CalEvent } from "../../bridge/calendar";
import { addDays, addMinutes, clock, DAY, dateOf, dayLabel, dayStart, hourName, MINUTE, minutesInto, once, place, stamp, wall, weekday } from "./time";

const HOUR = 60;
const PX = HOUR / 60;
const SNAP = 15;
const GUTTER = 56;

export interface Overlay {
  label: string;
  color: string;
  times: [string, string][];
}

interface Props {
  /** The days drawn: the ones seen, with `lead` more before them and as many after, so the days can be moved across without a gap. */
  days: number[];
  lead: number;
  /** How many days the ones drawn have been moved on by hand. A day keeps its place among the hours for as long as it is drawn, whatever is drawn or dropped beside it, so moving on draws only the days that are new. */
  ring: number;
  seen: number;
  zone: string;
  events: CalEvent[];
  selected: string | null;
  /** The event last made here, if any. */
  fresh: string | null;
  overlays: Overlay[];
  /** The zone the week is shown in, in short ("GMT-8"): it heads the hours. */
  zoneLabel: string;
  colorOf: (event: CalEvent) => string;
  onSelect: (key: string) => void;
  /** A right-click on an event: its menu, at the pointer. */
  onMenu: (key: string, at: { x: number; y: number }) => void;
  /** An empty stretch was dragged out, or something was dropped on it: start a new event there. */
  onNew: (start: string, end: string, guest?: string, allDay?: boolean) => void;
  /** A click on an empty time: it makes nothing. */
  onBlank: () => void;
  /** Moved or made longer by a drag: minutes along the wall clock of `zone`, for the start (the length stays) or for the end. */
  onMove: (event: CalEvent, shift: { zone: string; start?: number; end?: number }) => void;
}

interface Drag {
  kind: "new" | "move" | "resize";
  event?: CalEvent;
  /** Where the pointer went down, and where it is: a day and a minute of that day; `out` when it is over no day in sight. */
  from: { day: number; minute: number; out?: boolean };
  /** The date it went down on: the days drawn can change under a held event (they are moved across with two fingers), and `from.day` is counted anew from this. */
  on: number;
  to: { day: number; minute: number; out?: boolean };
  moved: boolean;
  /** Where on the screen the pointer went down: a new event is drawn out only once it has left that spot. */
  x: number;
  y: number;
}

/** How far a pointer travels, in pixels, before a press on an empty time is a drag and not a click with a shaky hand. */
const DRAGGED = 5;

let pen: CanvasRenderingContext2D | null = null;
/** How wide a word of an event's title is drawn, in pixels. */
function widthOf(word: string): number {
  if (!pen) {
    pen = document.createElement("canvas").getContext("2d");
    if (pen) pen.font = `550 12px ${getComputedStyle(document.body).fontFamily}`;
  }
  return pen ? once(`wide ${word}`, () => pen!.measureText(word).width) : word.length * 6.6;
}
const nextDate = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
/** A person's initials, from a name or the start of an email. */
const initials = (label: string) =>
  label
    .split("@")[0]
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");

/** How far on the hours' row stands for the places its days have gone round: the one number the row is moved by and a day gone round is moved back by. */
export const turnedBy = (ring: number, drawn: number, width: number) => (((ring % drawn) + drawn) % drawn) * width;

export function Grid({ days, lead, ring, seen, zone, events, selected, fresh, overlays, zoneLabel, colorOf, onSelect, onMenu, onNew, onBlank, onMove }: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const hours = useRef<HTMLDivElement>(null);
  /** A day's width, in whole pixels: every day stands a whole number of them along and is moved by a whole number, so a day and its name cannot part and no sheet is drawn anew for part of a pixel. The pixels left over widen the column of hours. */
  const [dayWidth, setDayWidth] = useState(160);
  const [spare, setSpare] = useState(0);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const read = () => {
      const day = Math.max(1, Math.floor((el.clientWidth - GUTTER) / seen));
      setDayWidth(day);
      setSpare(Math.max(0, el.clientWidth - GUTTER - day * seen));
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [seen]);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The days being dragged across in the all-day row. */
  const [span, setSpan] = useState<{ from: number; to: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  /** The "+N more" that is open: its day, where it hangs, and the events behind it. */
  const [more, setMore] = useState<{ day: number; top: number } | null>(null);
  useEffect(() => {
    if (!more) return;
    const close = (e: Event) => (e instanceof KeyboardEvent ? e.key === "Escape" : !(e.target as HTMLElement).closest(".cal-more-list, .cal-more")) && setMore(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => (window.removeEventListener("pointerdown", close), window.removeEventListener("keydown", close));
  }, [more]);

  useLayoutEffect(() => {
    // The day opens at 08:00, with room above the line for its own label.
    if (scroll.current) scroll.current.scrollTop = 8 * HOUR - 10;
  }, []);
  useEffect(() => {
    // The time now is read again as each minute begins, and when the window is come back to.
    let tick = 0;
    const read = () => {
      window.clearTimeout(tick);
      setNow(Date.now());
      tick = window.setTimeout(read, MINUTE - (Date.now() % MINUTE) + 20);
    };
    read();
    window.addEventListener("focus", read);
    return () => (window.clearTimeout(tick), window.removeEventListener("focus", read));
  }, []);

  const at = (e: { clientX: number; clientY: number }) => {
    const box = hours.current!.getBoundingClientRect();
    const width = dayWidth;
    const minute = Math.min(24 * 60, Math.max(0, (e.clientY - box.top) / PX));
    // Only a day that is seen under the pointer can be pointed at: the day itself, or what stands on it at its time (an event, a busy stretch, the "+N" of a full slot).
    // Whatever else is drawn there is no day, without being named here: the hour labels, the days' names and the all-day row, an event's panel, a menu or the list
    // of more lying over the days (over its own day too), what lies beside the grid or outside the window; the days kept ready on either side are never under it.
    const top = document.elementFromPoint(e.clientX, e.clientY);
    const under = top?.closest<HTMLElement>(".cal-column");
    const stands = under && (top === under || top!.closest(".cal-event, .cal-busy, .cal-more")?.parentElement === under);
    const on = under && stands && !under.inert && hours.current!.contains(under) ? days.indexOf(Number(under.dataset.day)) : -1;
    const day = on < 0 ? Math.min(days.length - 1, Math.max(0, Math.floor((e.clientX - box.left - GUTTER - spare) / width) - turned)) : on;
    return { day, minute: Math.round(minute / SNAP) * SNAP, out: on < 0 };
  };
  /** A minute of a shown day as an instant: by the wall clock, so it is right across a clock change. */
  const when = (day: number, minute: number) => addMinutes(days[day], minute, zone);

  // The drag as it is this instant: a press and release can arrive before the next draw.
  const held = useRef<Drag | null>(null);
  const letGo = useRef<(() => void) | null>(null);
  useEffect(() => () => letGo.current?.(), []);
  const begin = (kind: Drag["kind"], e: PointerEvent, event?: CalEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const from = at(e);
    held.current = { kind, event, from, on: days[from.day], to: from, moved: false, x: e.clientX, y: e.clientY };
    setDrag(held.current);
    // The pointer is followed over the whole window until it is let go: a card that goes to another day is drawn anew and no longer holds the pointer, and a release over the hour labels or beside the grid must still end the drag.
    // Where it is let go counts too: outside the window no move is told of, only the release. A drag the system takes away, or one whose grid is gone, is given up.
    const onMove_ = (ev: globalThis.PointerEvent) => follow.current.move(ev);
    // While it is held nothing is selected: the pointer passes over words (the open event's panel) on its way.
    const still = (ev: Event) => ev.preventDefault();
    const end = (ev?: globalThis.PointerEvent) => {
      for (const kind of ["pointerup", "pointercancel"] as const) window.removeEventListener(kind, end);
      window.removeEventListener("pointermove", onMove_);
      window.removeEventListener("selectstart", still);
      letGo.current = null;
      if (ev?.type === "pointerup") return follow.current.move(ev), follow.current.finish();
      held.current = null;
      setDrag(null);
    };
    letGo.current?.();
    letGo.current = end;
    window.addEventListener("pointermove", onMove_);
    window.addEventListener("selectstart", still);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    // A pointer that is not really down (a scripted one) cannot be captured; the drag still works inside the column.
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* nothing to capture */
    }
  };
  /** The held drag, its first day counted in the days drawn now; given up when that day is no longer among them. */
  const holding = () => {
    const drag = held.current;
    if (!drag || days[drag.from.day] === drag.on) return drag;
    const day = days.indexOf(drag.on);
    if (day < 0) return letGo.current?.(), null;
    setDrag((held.current = { ...drag, from: { ...drag.from, day } }));
    return held.current;
  };
  const move = (e: { clientX: number; clientY: number }) => {
    const drag = holding();
    if (!drag) return;
    // An empty time is only dragged across once the pointer has left where it went down.
    if (drag.kind === "new" && !drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAGGED) return;
    const to = at(e);
    if (to.day !== drag.to.day || to.minute !== drag.to.minute || to.out !== drag.to.out) setDrag((held.current = { ...drag, to, moved: true }));
  };
  /** How far a drag on an event went along the wall clock of `zone`; null when it did not. */
  const shiftOf = (d: Drag): { zone: string; start?: number; end?: number } | null => {
    if (d.kind === "move") {
      const by = (d.to.day - d.from.day) * 24 * 60 + d.to.minute - d.from.minute;
      return by ? { zone, start: by } : null;
    }
    const by = Math.round((wall(when(d.to.day, 0), zone) - wall(Date.parse(d.event!.end), zone)) / MINUTE) + d.to.minute;
    return by ? { zone, end: by } : null;
  };
  // Where a drag puts its event, as Rust works it out: the same answer the save will give, in an hour the clock shows twice too.
  const [placed, setPlaced] = useState<{ key: string; at: [number, number] } | null>(null);
  useEffect(() => {
    if (!drag?.event || !drag.moved) return;
    const shift = shiftOf(drag);
    const { key, start, end } = drag.event;
    if (!shift) return setPlaced({ key, at: [Date.parse(start), Date.parse(end)] });
    let live = true;
    void runCalendar<{ start: string; end: string }>("calendar.shift", { start, end, shift }).then((r) => live && setPlaced({ key, at: [Date.parse(r.start), Date.parse(r.end)] }));
    return () => {
      live = false;
    };
  }, [drag]);
  /** What a drag would make of its event: start and end as instants. */
  const outcome = (d: Drag): [number, number] | null => {
    if (d.kind === "new") {
      const [a, b] = d.from.minute <= d.to.minute ? [d.from.minute, d.to.minute] : [d.to.minute, d.from.minute];
      return [when(d.from.day, a), when(d.from.day, b > a ? b : a + 30)];
    }
    // Until Rust answers for where the pointer is now, the last answer stands.
    return placed?.key === d.event!.key ? placed.at : null;
  };
  const finish = () => {
    const drag = holding();
    if (!drag) return;
    held.current = null;
    setDrag(null);
    setPlaced(null);
    // Let go off the days (over the hour labels, beside the grid): the drag is given up, and nothing is made, moved or sent.
    if (drag.moved && drag.to.out) return;
    if (drag.kind === "new") {
      // A click on an empty time makes nothing: only a drag across it, or a double click, is a new event.
      if (!drag.moved) return onBlank();
      const [start, end] = outcome(drag)!;
      return onNew(stamp(start), stamp(end));
    }
    if (!drag.moved) return onSelect(drag.event!.key);
    // How far along the wall clock it went; which instant that is, in an hour the clock shows twice too, is Rust's to say.
    const shift = shiftOf(drag);
    if (shift) onMove(drag.event!, shift);
  };

  // The drag's handlers as they are now, for the window's listeners set when it began.
  const follow = useRef({ move, finish });
  follow.current = { move, finish };

  /** Arrow keys move between events: up and down through a day, left and right to the nearest in the next day with any. */
  const walk = (e: KeyboardEvent<HTMLElement>, key: string) => {
    const here = e.currentTarget;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      return onSelect(key);
    }
    if (!e.key.startsWith("Arrow")) return;
    e.preventDefault();
    e.stopPropagation();
    const inColumn = (column: Element | null) => [...(column?.querySelectorAll<HTMLElement>(".cal-event[tabindex]") ?? [])];
    let to: HTMLElement | undefined;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const all = inColumn(here.parentElement);
      to = all[all.indexOf(here) + (e.key === "ArrowDown" ? 1 : -1)];
    } else {
      let column = here.parentElement;
      // Only among the days seen: the ones kept ready either side are not walked into.
      while (!to && column && !column.inert) {
        column = (e.key === "ArrowRight" ? column.nextElementSibling : column.previousElementSibling) as HTMLElement | null;
        if (column?.inert) break;
        to = inColumn(column).sort((a, b) => Math.abs(a.offsetTop - here.offsetTop) - Math.abs(b.offsetTop - here.offsetTop))[0];
      }
    }
    to?.focus();
  };
  /** What a screen reader says for an event: its title, day, time and state. */
  const spoken = (e: CalEvent) =>
    [
      e.title || "No title",
      once(`date ${zone} ${e.start}`, () => new Date(e.start).toLocaleDateString([], { timeZone: zone, weekday: "long", month: "long", day: "numeric" })),
      e.all_day ? "all day" : `${clock(e.start, zone)} to ${clock(e.end, zone)}`,
      e.guests.length ? `${e.guests.length} ${e.guests.length === 1 ? "guest" : "guests"}` : "",
      e.unsent ? "invitation not sent" : e.pending ? "changes not sent" : e.queued ? "waiting to be sent" : "",
      e.reply === "needsAction" ? "not answered" : e.reply === "declined" ? "declined" : "",
    ]
      .filter(Boolean)
      .join(", ");

  const drop = (e: DragEvent) => {
    const guest = e.dataTransfer.getData("text/lokus-guest");
    if (!guest) return;
    e.preventDefault();
    const { day, minute, out } = at(e);
    if (out) return;
    const start = when(day, minute);
    onNew(stamp(start), stamp(start + 30 * MINUTE), guest);
  };

  // While something is dragged it is drawn where it would land.
  const ghost = drag?.moved && !drag.to.out ? outcome(drag) : null;
  const shown = ghost && drag?.event ? events.map((e) => (e.key === drag.event!.key ? { ...e, start: stamp(ghost[0]), end: stamp(ghost[1]) } : e)) : events;
  const today = dayStart(now, zone);
  /** Where the time now is drawn down the day, while today is among the days shown. */
  const nowTop = days.slice(lead, lead + seen).includes(today) ? Math.round(minutesInto(now, today, zone) * PX) : null;
  // Whole-day events: one bar each across the days it covers, in as few rows as they fit in.
  const dates = days.map((day) => dateOf(day + DAY / 2, zone));
  const rows: number[] = [];
  const allDay = shown
    .filter((e) => e.all_day && e.start.slice(0, 10) <= dates[dates.length - 1] && e.end.slice(0, 10) > dates[0])
    .sort((a, b) => a.start.localeCompare(b.start) || b.end.localeCompare(a.end))
    .map((event) => {
      const from = Math.max(0, dates.findIndex((d) => d >= event.start.slice(0, 10)));
      const to = Math.max(from, dates.findLastIndex((d) => d < event.end.slice(0, 10)));
      let row = rows.findIndex((end) => end < from);
      if (row < 0) row = rows.length;
      rows[row] = to;
      return { event, from, to, row, before: event.start.slice(0, 10) < dates[0], after: event.end.slice(0, 10) > nextDate(dates[dates.length - 1]) };
    });
  /** A press in the all-day row: the days dragged across become a whole-day event. */
  const dayAt = (e: { clientX: number }) => at({ clientX: e.clientX, clientY: 0 }).day;
  const allDayDone = () => {
    if (!span) return;
    setSpan(null);
    // A click on one day makes nothing: only a drag across days, or a double click, is a new event.
    if (span.from === span.to) return onBlank();
    const [a, b] = [Math.min(span.from, span.to), Math.max(span.from, span.to)];
    onNew(`${dates[a]}T00:00:00Z`, `${nextDate(dates[b])}T00:00:00Z`, undefined, true);
  };
  /** A double click on an empty time: a half-hour event there. */
  const twice = (e: MouseEvent) => {
    if (e.target !== e.currentTarget) return;
    const { day, minute } = at(e);
    const start = when(day, Math.min(minute, 24 * 60 - 30));
    onNew(stamp(start), stamp(start + 30 * MINUTE));
  };

  // How wide a card must be for its first word to show whole at the small size: the word, the strip and the gap.
  const firstWord = (e: CalEvent) => {
    const w = (e.title || "(No title)").split(/\s+/)[0];
    return Math.ceil((widthOf(w) * 10.5) / 12 - 0.21 * w.length) + 9;
  };
  // Which events a crowded slot shows before the rest: the open one always, then those going on now (of them, the longer title: it says more of what is happening), then the one just made.
  const first = (e: CalEvent) => (e.key === selected ? 0 : Date.parse(e.start) <= now && Date.parse(e.end) > now ? 2 - Math.min(999, e.title.length) / 1000 : `${e.calendar} ${Date.parse(e.start)} ${e.title}` === fresh ? 2 : 3);
  const laid = days.map((day, i) => place(shown, day, days[i + 1] ?? addDays(day, 1, zone), dayWidth, firstWord, first, (at) => minutesInto(at, day, zone)));
  const weekend = (day: number) => [0, 6].includes(weekday(day + DAY / 2, zone));

  /** A day's cards with their words: whole words on the lines each card has, then "…"; the time has a line only when one is left over. */
  const cards = (i: number) => {
    const made = laid[i].placed.map((p) => {
      const e = p.event;
      const tall = p.height * PX - 2;
      // Only the part no later event lies over is written on; the open event is drawn over the rest and out to the day's edge, so all of it is.
      // One of three hours or more has the room for its title already, and drawn over the rest would hide the day.
      const picked = e.key === selected && p.height < 180;
      // It stops at an event beside it that began with it or before it, and at the "+N": those stay in reach.
      const beside = [...laid[i].placed.filter((o) => o.top < p.top + 30), ...laid[i].more].filter((o) => o !== p && o.left >= p.right - 0.001 && o.top < p.top + p.height && ("height" in o ? o.top + o.height > p.top : true));
      const right = picked ? Math.min(1, ...beside.map((o) => o.left)) : p.right;
      const wide = (right - p.left) * (dayWidth - 8) - 2;
      const face = Math.min(tall, Math.max(14, picked ? tall : p.clear * PX - 1));
      // A line is 15 pixels; a part cut short by a later event closes its lines up to 13, so half an hour still holds two.
      const tight = face < 34 && face >= 29;
      const line = tight ? 13 : 15;
      const room = Math.floor((face - (tight ? 3 : 5)) / line);
      const short = room < 2;
      const dragged = drag?.event?.key === e.key && drag.moved;
      // The title is whole words on as many lines as the card has, then "…"; the time takes a line only when one is left over, so the title beats it.
      const over = (w: string) => widthOf(w) * (wide < 72 ? 10.5 / 12 : wide < 96 || tall < 18 ? 11 / 12 : 1) - (wide < 72 ? 0.21 * w.length : 0) > wide - (wide < 72 ? 8 : wide < 96 ? 10.5 : 17);
      const all = (e.title || "(No title)").split(/\s+/);
      /** The words fitted on so many lines; `cut` says words were left over. */
      const write = (words: string[], lines: number) => {
        const rows: string[] = [];
        const left = [...words];
        while (rows.length < lines && left.length) {
          let row = "";
          for (let next = left[0]; left.length && !over(next); next = `${row} ${left[0]}`) (row = next), left.shift();
          if (row) rows.push(row);
          else {
            // A word wider than the card goes on over the next line with a hyphen; on the last line it is cut to fit.
            const ends = rows.length === lines - 1;
            let part = [...left[0]];
            while (part.length > 1 && over(`${part.join("")}${ends ? "…" : "-"}`)) part = part.slice(0, -1);
            // Not one or two letters alone on the next line ("Roadma", "p"): the break moves back so three go on.
            const alone = left[0].length - part.length;
            if (!ends && alone > 0 && alone < 3 && part.length >= 6 - alone) part = part.slice(0, alone - 3);
            // A hyphen the word has is where it breaks, and it stays at the end of its line, never the start of the next ("Team-", "Planung").
            const own = part.lastIndexOf("-");
            if (!ends && own >= 2 && own < part.length - 1) part = part.slice(0, own + 1);
            else if (!ends && [...left[0]][part.length] === "-") part.push("-");
            const rest = [...left[0]].slice(part.length).join("");
            // Scripts written without spaces break anywhere and take no hyphen.
            const joins = (c: string) => /[\p{L}\p{N}]/u.test(c) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c);
            rows.push(`${part.join("")}${!ends && rest && joins(part[part.length - 1]) && joins([...rest][0]) ? "-" : ""}`);
            left[0] = rest;
            if (!left[0]) left.shift();
          }
        }
        return { rows, cut: left.length > 0 };
      };
      const lines = short ? 1 : room;
      const { rows, cut } = write(all, lines);
      // Words left over are always said by "…": the last line gives up words for it, then letters.
      const last = rows.length - 1;
      if (cut) {
        while (over(`${rows[last]}…`) && rows[last].includes(" ")) rows[last] = rows[last].slice(0, rows[last].lastIndexOf(" "));
        let end = [...rows[last].replace(/-$/, "")];
        while (end.length > 1 && over(`${end.join("")}…`)) end = end.slice(0, -1);
        rows[last] = `${end.join("")}…`;
      }
      return { p, e, tall, picked, right, face, tight, line, room, short, dragged, wide, all, lines, rows, cut, reads: rows.join(" "), over, write };
    });
    // Two cards side by side that would read the same though their titles differ: a cut one ends on the word that tells it apart ("…legal").
    for (const c of made) {
      if (!c.cut) continue;
      const twins = made.filter((o) => o !== c && o.reads === c.reads && o.e.title !== c.e.title && o.p.top < c.p.top + c.p.height && o.p.top + o.p.height > c.p.top);
      const at = Math.max(-1, ...twins.map((o) => c.all.findIndex((w, k) => w !== o.all[k])));
      if (at < 1) continue;
      let tail = `…${c.all[at]}`;
      while (tail.length > 2 && c.over(tail)) tail = tail.slice(0, -1);
      // On one line the first word stays in front of it where both fit ("Pricing…legal").
      const both = `${c.all[0]}${tail}`;
      c.rows = c.lines > 1 ? [...c.write(c.all.slice(0, at), c.lines - 1).rows, tail] : [c.over(both) ? tail : both];
    }
    return made;
  };

  // The days seen stand between the ones before and after them: the rows are drawn that far to the left, and the column of hours that far back, so it stays where it is.
  // Among the hours a day stands in the place its number gives it, round and round the places there are, and one that has gone round is moved on by the width of them all (the same whole pixels the row is moved by): so the first day drawn stands `turned` places in.
  const turned = ((ring % days.length) + days.length) % days.length;
  const [slidHours, staysHours] = [-1, 1].map((way) => ({ transform: `translateX(${way * (lead * dayWidth + turnedBy(ring, days.length, dayWidth))}px)` }));
  const slid = { transform: `translateX(${-lead * dayWidth}px)` };
  const stays = { transform: `translateX(${lead * dayWidth}px)` };
  return (
    <div className="cal-grid" role="group" aria-label="Events. Arrow keys move between them, Enter opens one." style={{ "--days": days.length, "--day": `${dayWidth}px`, "--gutter": `${GUTTER + spare}px` } as CSSProperties}>
      <div className="cal-scroll" ref={scroll} onDragOver={(e) => e.dataTransfer.types.includes("text/lokus-guest") && e.preventDefault()} onDrop={drop}>
        {/* The rows are wider than what is seen: what is not seen of them is cut off here, so nothing can be scrolled across to it. */}
        <div className="cal-across">
        <div className="cal-top">
          <div className="cal-head" style={slid}>
            <div className="cal-gutter" style={stays} title="The time zone the week is shown in">
              {zoneLabel}
            </div>
            {days.map((day) => {
              const label = dayLabel(day + DAY / 2, zone);
              return (
                <div key={day} className={`cal-day-name${day === today ? " today" : ""}${weekend(day) ? " weekend" : ""}`}>
                  <span>{label.name}</span>
                  <b>{label.number}</b>
                </div>
              );
            })}
          </div>
          <div className="cal-allday" style={slid} onPointerMove={(e) => span && dayAt(e) !== span.to && setSpan({ ...span, to: dayAt(e) })} onPointerUp={allDayDone} onPointerLeave={() => setSpan(null)}>
            <div className="cal-gutter" style={{ ...stays, gridRow: `1 / span ${Math.max(1, rows.length)}` }}>
              All-day
            </div>
            {days.map((day, i) => (
              <div
                key={day}
                className={`cal-allday-cell${weekend(day) ? " weekend" : ""}${span && i >= Math.min(span.from, span.to) && i <= Math.max(span.from, span.to) ? " picked" : ""}`}
                style={{ gridColumn: i + 2, gridRow: `1 / span ${Math.max(1, rows.length)}` }}
                title="Double-click, or drag across days, for an all-day event"
                onPointerDown={(e) => e.button === 0 && setSpan({ from: i, to: i })}
                onDoubleClick={() => onNew(`${dates[i]}T00:00:00Z`, `${nextDate(dates[i])}T00:00:00Z`, undefined, true)}
              />
            ))}
            {allDay.map(({ event: e, from, to, row, before, after }) => (
              <button
                key={e.key}
                className={`cal-chip${e.key === selected ? " selected" : ""}${e.key === "draft" ? " draft" : ""}${before ? " before" : ""}${after ? " after" : ""}`}
                style={{ "--c": colorOf(e), gridColumn: `${from + 2} / ${to + 3}`, gridRow: row + 1 } as CSSProperties}
                title={e.key === "draft" ? `${e.title}\nNew, not sent yet` : e.title}
                aria-label={spoken(e)}
                aria-pressed={e.key === selected}
                tabIndex={to < lead || from >= lead + seen ? -1 : undefined}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={() => onSelect(e.key)}
                onContextMenu={(ev) => (ev.preventDefault(), onMenu(e.key, { x: ev.clientX, y: ev.clientY }))}
              >
                {e.title || "(No title)"}
              </button>
            ))}
          </div>
        </div>
        <div className="cal-hours" ref={hours} style={{ ...slidHours, height: 24 * HOUR }}>
          <div className="cal-gutter" style={staysHours}>
            {Array.from({ length: 23 }, (_, h) => (
              // An hour's label gives way to the time now when the two would touch.
              <span key={h} style={{ top: (h + 1) * HOUR, visibility: nowTop !== null && Math.abs(nowTop - (h + 1) * HOUR) < 14 ? "hidden" : undefined }}>
                {hourName(h + 1)}
              </span>
            ))}
            {nowTop !== null && (
              <b className="cal-now-at" style={{ top: nowTop }}>
                {clock(now, zone)}
              </b>
            )}
          </div>
          {nowTop !== null && <div className="cal-now-week" style={{ top: nowTop }} />}
          {days.map((day, i) => {
            const next = days[i + 1] ?? addDays(day, 1, zone);
            return (
              <div key={day} data-day={day} inert={i < lead || i >= lead + seen} className={`cal-column${weekend(day) ? " weekend" : ""}`} style={{ gridArea: `1 / ${((turned + i) % days.length) + 2}`, transform: turned + i >= days.length ? `translateX(${days.length * dayWidth}px)` : undefined }} onPointerDown={(e) => begin("new", e)} onDoubleClick={twice}>
                {overlays.map((o) =>
                  o.times
                    .filter(([s, e]) => Date.parse(s) < next && Date.parse(e) > day)
                    .map(([s, e]) => {
                      const top = Math.max(0, minutesInto(Date.parse(s), day, zone));
                      const bottom = Math.min(24 * 60, minutesInto(Date.parse(e), day, zone));
                      return (
                        <div key={`${o.label}${s}`} className="cal-busy" role="img" aria-label={`${o.label} is busy ${clock(s, zone)} to ${clock(e, zone)}`} style={{ top: top * PX, height: (bottom - top) * PX - 2, "--c": o.color } as CSSProperties}>
                          {/* The initials sit in the corner only when no event's words are there. */}
                          {!laid[i].placed.some((p) => p.right > 0.8 && p.top < top + 20 / PX && p.top + p.height > top) && <i>{initials(o.label)}</i>}
                        </div>
                      );
                    }),
                )}
                {cards(i).map(({ p, e, tall, picked, right, face, tight, line, room, short, dragged, wide, rows }) => {
                  const title = rows.join(short ? " " : "\n");
                  const words = (
                    <>
                      <b className={short ? "one" : ""}>{title}</b>
                      {(short || rows.length < room) && (
                        <span>
                          <i>{clock(e.start, zone)}</i>
                          <i>{e.pending || e.unsent ? " · not sent" : e.queued ? " · waiting" : ` – ${clock(e.end, zone)}`}</i>
                        </span>
                      )}
                    </>
                  );
                  return (
                    <div
                      key={e.key}
                      className={`cal-event${e.key === selected ? " selected" : ""}${e.reply === "needsAction" ? " unanswered" : ""}${e.reply === "declined" ? " declined" : ""}${e.reply === "tentative" ? " tentative" : ""}${e.pending || e.unsent ? " pending" : ""}${e.key === "draft" ? " draft" : ""}${short ? " short" : ""}${tight ? " tight" : ""}${tall < 18 ? " tiny" : ""}${wide < 96 ? " lane" : ""}${wide < 72 ? " slim" : ""}${short ? "" : " wraps"}${dragged ? " dragged" : ""}`}
                      style={{ top: p.top * PX, height: tall, left: `calc((100% - 8px) * ${p.left} + 1px)`, width: `calc((100% - 8px) * ${right - p.left} - 2px)`, zIndex: picked ? 16 : p.depth + 1, "--c": colorOf(e), "--h": `${face}px`, "--tall": `${tall}px` } as CSSProperties}
                      title={`${e.title || "(No title)"}\n${clock(e.start, zone)} – ${clock(e.end, zone)}${e.key === "draft" ? "\nNew, not sent yet" : ""}`}
                      role="button"
                      tabIndex={0}
                      aria-label={spoken(e)}
                      aria-pressed={e.key === selected}
                      onKeyDown={(ev) => walk(ev, e.key)}
                      onPointerDown={(ev) => (e.mine ? begin("move", ev, e) : (ev.stopPropagation(), ev.button === 0 && onSelect(e.key)))}
                      onContextMenu={(ev) => (ev.preventDefault(), onMenu(e.key, { x: ev.clientX, y: ev.clientY }))}
                    >
                      {short ? <div className="cal-line">{words}</div> : <div className="cal-words" style={{ maxHeight: room * line }}>{words}</div>}
                      {e.mine && <u className="cal-resize" onPointerDown={(ev) => begin("resize", ev, e)} />}
                    </div>
                  );
                })}
                {laid[i].more.map((m) => (
                  <button
                    key={`more${m.top}`}
                    className="cal-more"
                    style={{ top: m.top * PX, left: `calc((100% - 8px) * ${m.left} + 1px)`, width: `calc((100% - 8px) * ${m.right - m.left} - 2px)`, zIndex: m.depth + 1 }}
                    title={`${m.events.length} more at ${clock(m.events[0].start, zone)}: ${m.events.map((e) => e.title || "(No title)").join(", ")}`}
                    aria-label={`${m.events.length} more events at ${clock(m.events[0].start, zone)}`}
                    aria-haspopup="menu"
                    aria-expanded={more?.day === day && more.top === m.top}
                    onPointerDown={(ev) => ev.stopPropagation()}
                    onClick={() => setMore(more?.day === day && more.top === m.top ? null : { day, top: m.top })}
                  >
                    +{m.events.length}
                    {(m.right - m.left) * dayWidth >= 56 ? " more" : ""}
                  </button>
                ))}
                {more?.day === day && laid[i].more.some((m) => m.top === more.top) && (
                  <div className={`cal-more-list${i >= lead + seen - 1 && seen > 1 ? " left" : ""}`} role="menu" style={{ top: more.top * PX + 20 }} onPointerDown={(ev) => ev.stopPropagation()}>
                    {laid[i].more.find((m) => m.top === more.top)!.events.map((e) => (
                      <button key={e.key} role="menuitem" style={{ "--c": colorOf(e) } as CSSProperties} title={e.title} onClick={() => (setMore(null), onSelect(e.key))}>
                        <i />
                        <b>{e.title || "(No title)"}</b>
                        <small>{clock(e.start, zone)}</small>
                      </button>
                    ))}
                  </div>
                )}
                {ghost && drag?.kind === "new" && drag.from.day === i && <div className="cal-event ghost" style={{ top: minutesInto(ghost[0], day, zone) * PX, height: ((ghost[1] - ghost[0]) / MINUTE) * PX - 1, left: 1, width: "calc(100% - 8px)" }} />}
                {ghost && ghost[0] >= day && ghost[0] < next && (
                  <div className="cal-tip" style={{ top: Math.max(0, minutesInto(ghost[0], day, zone) * PX - 24) }}>
                    {clock(ghost[0], zone)} – {clock(ghost[1], zone)}
                  </div>
                )}
                {day === today && nowTop !== null && <div className="cal-now" style={{ top: nowTop }} />}
              </div>
            );
          })}
        </div>
        </div>
      </div>
    </div>
  );
}
