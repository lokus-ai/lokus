/** @part-of ui.calendar */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { glide, restAt } from "../../shell/glide";
import { onCalendarSynced, runCalendar, syncCalendar, type CalBlock, type CalBusy, type CalEvent, type CalMember, type CalSlot, type CalStatus } from "../../bridge/calendar";
import { formatKeys } from "../../shell/commands";
import { ownUndo } from "../../shell/workspace";
import { Icon } from "../../shell/Icon";
import { EventPanel, hours, type Scope } from "./EventPanel";
import { Grid, turnedBy, type Overlay } from "./Grid";
import { showContextMenu } from "../../shell/contextMenu";
import { pickMenu } from "./menu";
import { MiniMonth } from "./MiniMonth";
import { Pick } from "./Pick";
import { ZonePick } from "./ZonePick";
import { addDays, age, clock, dayStart, instant, localZone, offsetName, setHours24, span, stamp, weekday, WEEK_STARTS } from "./time";
import { ownTips } from "./tips";
import "./calendar.css";

const PEOPLE = ["#b266d9", "#e2674a", "#3aa675", "#d9a400", "#4f7cff"];
const DRAFT = "draft";
/** The colours a calendar can be given. */
const COLORS: [string, string][] = [["#4f7cff", "Blue"], ["#b266d9", "Purple"], ["#e2674a", "Red"], ["#d9a400", "Yellow"], ["#3aa675", "Green"], ["#2a9d9d", "Teal"], ["#8d8c87", "Grey"]];
/** The narrowest a day is drawn. */
/** What a sign-in button says while the sign-in is open in the browser: pressing it starts the sign-in again. */
const DAY_MIN = 136;
/** The calendar width at which the event on the right fits beside the week. */
const PANEL_FITS = 1530;
const SIDE_WIDE = 220;
const PANEL_WIDE = 300;
/** How narrow and how wide each may be dragged. */
const [SIDE_LEAST, SIDE_MOST, PANEL_LEAST, PANEL_MOST] = [180, 360, 280, 480];
/** The width the event panel covers when it lies over the week. */
const PANEL_OVER = 320;
/** The least the week keeps beside the event panel: its bar still shows the month, Today, the arrows and New. */
const BAR_MIN = 600;
/** The list on the left is beside the week or not there, never over it: it needs its least width beside the least the week keeps. */
const SIDE_FITS = SIDE_LEAST + BAR_MIN;
const kept = (name: string, fallback: string) => localStorage.getItem(`lokus.calendar.${name}`) ?? fallback;
const keep = (name: string, value: string) => localStorage.setItem(`lokus.calendar.${name}`, value);

/** A new event not yet made: it outlives the calendar being left for another tab, and is there on coming back. */
let unsaved: CalEvent | null = null;
/** The id that new event is made under, so sending it a second time makes no second event. */
let unsavedId = "";

interface Props {
  onOpen: (path: string) => void;
  onNotice: (message: string) => void;
  /** An event opened with no room beside the week (true), or closed again (false): the shell folds its right panel meanwhile. */
  onRoom: (make: boolean) => number;
}

/** The calendar: accounts and people on the left, the week in the middle, the event on the right. */
/** The month the days seen begin in. It can be told a day by itself, so it follows the days while they are moved across without the week being drawn anew. */
function Month({ day, zone, tight, tell }: { day: number; zone: string; tight: number; tell: { current: (day: number) => void } }) {
  const [at, setAt] = useState(day);
  useEffect(() => setAt(day), [day]);
  tell.current = setAt;
  const noon = new Date(at + 12 * 3_600_000);
  const month = noon.toLocaleDateString([], { timeZone: zone, month: tight ? "short" : "long" });
  const year = noon.toLocaleDateString([], { timeZone: zone, year: "numeric" });
  return (
    <h2 title={`${month} ${year}`}>
      {month}
      {tight < 3 && <span> {year}</span>}
    </h2>
  );
}

export default function CalendarView({ onOpen, onNotice, onRoom }: Props) {
  const [status, setStatus] = useState<CalStatus | null>(null);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [members, setMembers] = useState<CalMember[]>([]);
  /** People met in the events kept on this device, as Rust counted them: offered while a guest is typed. */
  const [met, setMet] = useState<{ email: string; name: string }[]>([]);
  const guestOffers = useMemo(() => {
    const team = members.flatMap((m) => m.emails.map((email) => ({ email: email.toLowerCase(), name: m.name })));
    return [...team, ...met.filter((x) => !team.some((t) => t.email === x.email))];
  }, [members, met]);
  const [zone, setZone] = useState(() => kept("zone", localZone));
  const [count, setCount] = useState(() => Number(kept("days", "7")));
  const [anchor, setAnchorNow] = useState(() => Date.now());
  /** The days were moved across by hand: a week then starts on the day they were left at, not on the week's first day. */
  const [loose, setLoose] = useState(false);
  const [selected, setSelected] = useState<string | null>(() => (unsaved ? DRAFT : null));
  const [draft, setDraft] = useState<CalEvent | null>(unsaved);
  useEffect(() => void (unsaved = draft), [draft]);
  const [scope, setScope] = useState<Scope>("this");
  const [people, setPeople] = useState<string[]>(() => JSON.parse(kept("people", "[]")) as string[]);
  const [shownMembers, setShownMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState<CalBusy[]>([]);
  const [briefing, setBriefing] = useState<{ text: string; events: CalEvent[] }>({ text: "", events: [] });
  const [offline, setOffline] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [slots, setSlots] = useState<{ minutes: number; found: CalSlot[] | null; unknown: string[] } | null>(null);
  const [person, setPerson] = useState("");
  /** Delete was asked for on an event with guests: the panel asks once whether to tell them. */
  const [deleting, setDeleting] = useState(false);
  /** What the open folder says before a meeting note is written into it (a team's folder syncs). */
  const [noteAsk, setNoteAsk] = useState<string | null>(null);
  // The screen is laid out by the room it has: how wide the calendar is, and the week inside it.
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => (rootEl ? ownTips(rootEl) : undefined), [rootEl]);
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(1440);
  const [weekWidth, setWeekWidth] = useState(900);
  useEffect(() => {
    if (!rootEl || !mainEl) return;
    const watch = new ResizeObserver(() => (setWidth(rootEl.clientWidth), setWeekWidth(mainEl.clientWidth)));
    watch.observe(rootEl);
    watch.observe(mainEl);
    return () => watch.disconnect();
  }, [rootEl, mainEl]);
  /** The calendar list sits beside the week, which shows fewer days for it; narrower than this there is no list. */
  const sideFits = width >= SIDE_FITS;
  /** The event and today's summary sit beside the week; below this the event opens over it. */
  const wide = width >= PANEL_FITS;
  /** How much the bar has to give up: 0 nothing, 1 key hints and long names, 2 words for icons, 3 the rest. */
  const tight = weekWidth < 520 ? 3 : weekWidth < 660 ? 2 : weekWidth < 740 ? 1 : 0;
  /** The list on the left: kept open or folded as the person left it; over the week when it has no room beside it. */
  /** How wide the list on the left and the event on the right are: dragged by their edge, and kept like the days shown. */
  const [sideWide, setSideWide] = useState(() => Math.min(SIDE_MOST, Math.max(SIDE_LEAST, Number(kept("side-width", String(SIDE_WIDE))) || SIDE_WIDE)));
  const [panelWide, setPanelWide] = useState(() => Math.min(PANEL_MOST, Math.max(PANEL_LEAST, Number(kept("panel-width", String(PANEL_WIDE))) || PANEL_WIDE)));
  /** An edge is taken hold of: the pointer is followed until it lets go; a double click puts the width back. */
  const resize = (which: "side" | "panel") => ({
    onPointerDown: (down: React.PointerEvent<HTMLDivElement>) => {
      if (down.button !== 0) return;
      down.preventDefault();
      const handle = down.currentTarget;
      // Neither is dragged past what fits: the week keeps its least width, and an event beside it stays beside it.
      const [from, set, least, most] =
        which === "side"
          ? ([sideNow, setSideWide, SIDE_LEAST, Math.max(SIDE_LEAST, Math.min(SIDE_MOST, width - BAR_MIN - (beside && panel ? PANEL_LEAST : 0)))] as const)
          : ([panelNow, setPanelWide, PANEL_LEAST, Math.min(PANEL_MOST, spare)] as const);
      let last = from;
      handle.setPointerCapture(down.pointerId);
      handle.classList.add("held");
      const move = (e: PointerEvent) => set((last = Math.round(Math.min(most, Math.max(least, from + (which === "side" ? 1 : -1) * (e.clientX - down.clientX))))));
      const up = () => {
        handle.classList.remove("held");
        handle.removeEventListener("pointermove", move);
        keep(`${which}-width`, String(last));
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up, { once: true });
      handle.addEventListener("pointercancel", up, { once: true });
    },
    onDoubleClick: () => (which === "side" ? (setSideWide(SIDE_WIDE), keep("side-width", String(SIDE_WIDE))) : (setPanelWide(PANEL_WIDE), keep("panel-width", String(PANEL_WIDE)))),
  });
  const [side, setSide] = useState(() => kept("side", "1") === "1");
  /** The list's width now: the one it was dragged to, or less when the week would be left under its least. */
  const sideNow = Math.min(sideWide, Math.max(SIDE_LEAST, width - BAR_MIN));
  /** Today's summary, opened over the week when it has no room beside it. */
  const [dayOpen, setDayOpen] = useState(false);
  /** An open event takes its own column while a readable day still fits beside it, so its own day is never covered; narrower, it lies over the week. */
  const spare = width - (sideFits && side ? sideNow : 0) - BAR_MIN;
  const beside = spare >= PANEL_LEAST;
  /** The event's width now: the one it was dragged to, or less when the window has no room for that. */
  const panelNow = Math.min(panelWide, Math.max(PANEL_LEAST, spare));
  /** The day of the open event while its panel lies over the week. */
  const [pin, setPin] = useState<number | null>(null);
  // As many days as fit readably: never thin columns. A week steps down to 5, 3, 2, then a day.
  // An event opened beside the week narrows its days and does not take any away: the days in view stay the same ones.
  const roomNow = Math.max(1, Math.floor((weekWidth - 56) / DAY_MIN));
  const roomFree = useRef(roomNow);
  // Whether an event's panel was drawn last time (it is known further down, once the event is).
  const panelDrawn = useRef(false);
  const panelOpen = panelDrawn.current;
  if (!panelOpen) roomFree.current = roomNow;
  const room = panelOpen && beside ? Math.max(roomNow, Math.min(roomFree.current, Math.floor((weekWidth + panelNow - 56) / DAY_MIN))) : roomNow;
  // The view chosen is never changed by the window: when not all its days fit, as many as do are drawn, from the day in view.
  const fit = Math.min(count, room);
  const week = fit === 7;
  const turn = fit;

  const days = useMemo(() => {
    const day = dayStart(anchor, zone);
    // A whole week starts on the first weekday where the person lives; fewer days start on the day in view.
    let first = week && !loose ? addDays(day, -((weekday(day + 3_600_000 * 12, zone) - WEEK_STARTS + 7) % 7), zone) : day;
    // A panel lying over the week covers its last days: the open event's day is kept among the ones still seen.
    if (pin !== null) {
      const clear = Math.max(1, Math.floor((weekWidth - PANEL_OVER - 56) / ((weekWidth - 56) / fit)));
      const at = Math.round((dayStart(pin, zone) - first) / 86_400_000);
      if (at >= clear && at < fit) first = addDays(first, at - clear + 1, zone);
    }
    return Array.from({ length: fit }, (_, i) => addDays(first, i, zone));
  }, [anchor, fit, week, loose, zone, pin, weekWidth]);
  const from = days[0];
  // As many days again are drawn either side of the ones seen, so the days can be moved across by hand with no gap coming into view.
  const strip = useMemo(() => Array.from({ length: 3 * fit }, (_, i) => addDays(days[0], i - fit, zone)), [days, fit, zone]);
  const to = addDays(days[days.length - 1], 1, zone);

  const fail = useCallback((e: unknown) => onNotice(e instanceof Error ? e.message : "The calendar could not do that."), [onNotice]);
  // The days asked for reach four turns either side of the ones shown: the next days are drawn from what is already here the moment they are turned to, and days moved across by hand never come into view empty.
  const range = useRef({ from, to, zone, reach: 4 * turn, turn });
  range.current = { from, to, zone, reach: 4 * turn, turn };
  const asked = useRef(0);
  /** The stretch of days whose events are kept, and the latest far turn asked for. */
  const have = useRef([0, 0]);
  const going = useRef(0);
  /** Turns to a moment. Days whose events are kept are drawn at once; days further off are read first, so the week never draws empty and then fills. */
  const setAnchor = useCallback((at: number, keep = false) => {
    const mine = ++going.current;
    // Today, a day picked in the small month and the like show a week from its first day again; the arrows keep the days as they were left.
    if (!keep) setLoose(false);
    const { zone } = range.current;
    if (addDays(at, -7, zone) >= have.current[0] && addDays(at, 8, zone) <= have.current[1]) return setAnchorNow(at);
    const [from, to] = [addDays(at, -21, zone), addDays(at, 22, zone)];
    void runCalendar<{ events: CalEvent[] }>("calendar.events", { from: stamp(from), to: stamp(to) }).then(
      (e) => {
        if (mine !== going.current) return;
        // The open event is kept through the turn, as it is on a near one.
        setEvents((old) => [...e.events, ...old.filter((x) => x.key === openKey.current && !e.events.some((y) => y.key === x.key))]);
        have.current = [from, to];
        setAnchorNow(at);
      },
      () => mine === going.current && setAnchorNow(at),
    );
  }, []);
  const openKey = useRef(selected);
  openKey.current = selected;

  const refresh = useCallback(async () => {
    const { from, to, zone, reach } = range.current;
    const mine = ++asked.current;
    try {
      // The events are drawn as soon as they are read: the accounts' state, which takes longer, is not waited for.
      const state = runCalendar<CalStatus>("calendar.status");
      const e = await runCalendar<{ events: CalEvent[] }>("calendar.events", { from: stamp(addDays(from, -reach, zone)), to: stamp(addDays(to, reach, zone)) });
      // The open event stays open however far the days are turned from it: it is read by itself once it is outside the stretch kept.
      const key = openKey.current;
      const far = key && key !== DRAFT && !e.events.some((x) => x.key === key) ? (await runCalendar<{ event: CalEvent | null }>("calendar.event.get", { key })).event : null;
      if (far) e.events.push(far);
      // An answer for days since turned away from is dropped: the newer one is on its way.
      if (mine !== asked.current) return void state.catch(() => undefined);
      // Hours kept for a whole-day event are no use once it has hours again, wherever that was done.
      for (const event of e.events) if (!event.all_day) hours.delete(event.key);
      setEvents(e.events);
      have.current = [addDays(from, -reach, zone), addDays(to, reach, zone)];
      const s = await state;
      if (mine !== asked.current) return;
      setHours24(s.hours24);
      setStatus(s);
      setBriefing(await runCalendar<{ text: string; events: CalEvent[] }>("calendar.briefing", { zone }));
      // The open folder may not be a team's, or there may be none: then nobody is listed.
      setMembers(await runCalendar<{ members: CalMember[] }>("calendar.team").then((t) => t.members, () => []));
    } catch (e) {
      fail(e);
    }
  }, [fail]);

  /** While the days are being moved across by hand: the accounts are not asked again for every day passed, only the events further on are read. */
  const sliding = useRef(false);
  const ahead = useCallback(() => {
    const { from, to, zone, reach, turn } = range.current;
    if (addDays(from, -2 * turn, zone) >= have.current[0] && addDays(to, 2 * turn, zone) <= have.current[1]) return;
    const [a, b] = [addDays(from, -reach, zone), addDays(to, reach, zone)];
    have.current = [a, b];
    void runCalendar<{ events: CalEvent[] }>("calendar.events", { from: stamp(a), to: stamp(b) }).then(
      (e) => setEvents((old) => [...e.events, ...old.filter((x) => x.key === openKey.current && !e.events.some((y) => y.key === x.key))]),
      () => undefined,
    );
  }, []);
  useEffect(() => (sliding.current ? ahead() : void refresh()), [refresh, ahead, from, to, zone]);
  useEffect(() => onCalendarSynced((changed, off) => (off !== undefined && setOffline(off), changed && void refresh())), [refresh]);
  useEffect(() => {
    syncCalendar();
  }, []);

  // A colleague's busy times, asked of the provider for the days in view.
  useEffect(() => {
    // Nobody to ask about: the list stays the empty one it is, so a day passed is not drawn twice.
    if (!people.length || !status?.accounts.length) return setBusy((was) => (was.length ? [] : was));
    let stale = false;
    // Asked once the days in view have settled: turning the week is one question, not one per step.
    const ask = window.setTimeout(() => void runCalendar<{ busy: CalBusy[] }>("calendar.busy", { emails: people, from: stamp(from), to: stamp(to) }).then((b) => !stale && setBusy(b.busy), () => undefined), 150);
    return () => void ((stale = true), window.clearTimeout(ask));
  }, [people, from, to, status?.accounts.length]);

  const mine = useMemo(() => new Set(status?.accounts.map((a) => a.email) ?? []), [status]);
  const overlays: Overlay[] = useMemo(
    () => [
      ...members.filter((m) => shownMembers.includes(m.member)).map((m, i) => ({ label: m.name || m.member, color: PEOPLE[i % PEOPLE.length], times: m.busy })),
      ...busy.filter((b) => b.known).map((b, i) => ({ label: b.email, color: PEOPLE[(i + 2) % PEOPLE.length], times: b.times })),
    ],
    [members, shownMembers, busy],
  );
  const colors = useMemo(() => new Map(status?.calendars.map((c) => [`${c.account}|${c.id}`, c.color]) ?? []), [status]);
  const colorOf = useCallback((e: CalEvent) => colors.get(`${e.account}|${e.calendar}`) ?? "#4f7cff", [colors]);

  // A delete that can still be undone: hidden here, not yet asked of the provider.
  const gone = useRef<{ args: Record<string, unknown>; timer: number } | null>(null);
  const [hidden, setHidden] = useState<{ key?: string; series?: string; title: string } | null>(null);
  const kept_ = hidden ? events.filter((e) => (hidden.series ? e.series !== hidden.series : e.key !== hidden.key)) : events;
  /** The events of the days drawn (the ones seen and as many either side), out of the wider stretch kept. A whole-day event is held as dates, so a day either side is let through; the week places it. */
  const shown = useMemo(() => {
    const [first, last] = [strip[0], addDays(strip[strip.length - 1], 1, zone)];
    const seen = kept_.filter((e) => Date.parse(e.end) > first - (e.all_day ? 86_400_000 : 0) && Date.parse(e.start) < last + (e.all_day ? 86_400_000 : 0));
    return draft ? [...seen, draft] : seen;
  }, [kept_, draft, strip, zone]);
  const current = selected === DRAFT ? draft : (events.find((e) => e.key === selected) ?? null);

  // When a panel takes room and fewer days fit, the open event's day stays among them.
  useEffect(() => {
    if (!current) return;
    // An all-day event is held as dates, not instants.
    const [start, end] = current.all_day
      ? [instant(Date.parse(current.start), zone), instant(Date.parse(current.end), zone)]
      : [Date.parse(current.start), Date.parse(current.end)];
    if (start >= to || Math.max(end, start + 1) <= from) setAnchor(dayStart(start, zone) + 12 * 3_600_000);
  }, [fit, current?.key]);
  // No room for the event beside the week: the assistant folds away while it is open, and comes back after.
  const open = !!current;
  const [freed, setFreed] = useState(0);
  useEffect(() => {
    if (open && !beside && !freed) setFreed(onRoom(true));
    // Closed, or the window widened until week, event and assistant all fit: it comes back
    // (not while a field is being typed in: the assistant takes the keys when it appears).
    else if (!open || (freed && !document.activeElement?.matches("input, textarea, [contenteditable]") && width - freed - (width - freed >= SIDE_FITS && side ? sideWide : 0) - panelWide >= BAR_MIN)) setFreed(onRoom(false));
  }, [open, beside, width]);
  useEffect(() => () => void onRoom(false), []);
  // The event panel leaves over a moment: the event it showed is kept that long.
  const [left, setLeft] = useState<CalEvent | null>(null);
  const before = useRef<CalEvent | null>(null);
  // Before the window is drawn again: the panel is never gone for one picture and back for its leaving.
  useLayoutEffect(() => {
    const was = before.current;
    before.current = current;
    if (current || !was || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setLeft(null);
    setLeft(was);
    const done = window.setTimeout(() => setLeft(null), 140);
    return () => window.clearTimeout(done);
  }, [current?.key]);
  const panel = current ?? left;
  panelDrawn.current = !!panel;
  // A change in how many days are shown is eased in.
  const held = useRef<{ day: string; left: number; at: number } | null>(null);
  useLayoutEffect(() => {
    const from = held.current && performance.now() - held.current.at < 1000 ? held.current : null;
    held.current = null;
    if (!mainEl || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const column = from && mainEl.querySelector<HTMLElement>(`[data-day="${from.day}"]`);
    const shift = column && from ? from.left - column.getBoundingClientRect().left : 0;
    mainEl.querySelector(".cal-grid")?.animate([{ opacity: 0.35, transform: `translateX(${shift}px)` }, { opacity: 1, transform: "none" }], { duration: 140, easing: "ease-out" });
  }, [fit]);
  /** Turn the days shown: a week at a time for a week, otherwise as many days as are shown. They are drawn at once, with nothing moving. */
  const turnBy = (by: number) => setAnchor(addDays(from, by * turn, zone), true);

  // Two fingers moved sideways, or the wheel with Shift held, move the days across: they follow the fingers exactly, and what the trackpad sends
  // after the fingers lift carries them on. Once it is still they come to rest on a day, eased; how far and how fast they were going decides which.
  // Nothing is drawn anew while they move but one day at a time as it is passed: the rows are moved, and the column of hours moved back.
  const tellMonth = useRef((_day: number) => {});
  const pass = useRef((_days: number) => {});
  const [ring, setRing] = useState(0);
  const ringNow = useRef(ring);
  ringNow.current = ring;
  pass.current = (by) => (setAnchorNow(addDays(from, by, zone)), setLoose(true), setRing(ring + by));
  const refreshNow = useRef(refresh);
  refreshNow.current = refresh;
  useEffect(() => {
    if (!mainEl) return;
    let [off, speed, last, axis, idle, named] = [0, 0, 0, "", 0, 0];
    /** Stops the days where they are, while they are coming to rest. */
    let stop: (() => void) | null = null;
    const rows = () => [...mainEl.querySelectorAll<HTMLElement>(".cal-head, .cal-allday, .cal-hours")];
    // A day's width, and how far left the rows stand at rest (the days drawn before the ones seen).
    const measure = () => {
      const all = mainEl.querySelectorAll(".cal-day-name");
      const width = all[0]?.getBoundingClientRect().width ?? 0;
      return { width, home: Math.round((all.length / 3) * width), drawn: all.length };
    };
    let sizes = { width: 0, home: 0, drawn: 1 };
    // Where each row and its column of hours stand when the days are `x` across. The hours' row stands further on by the places its days have gone round (see Grid).
    const where = (x: number, { width, drawn } = sizes) =>
      rows().flatMap((el) => {
        const by = x + (el.classList.contains("cal-hours") ? turnedBy(ringNow.current, drawn, width) : 0);
        return [{ el, to: -by }, { el: el.querySelector<HTMLElement>(":scope > .cal-gutter")!, to: by }];
      });
    const put = (x: number) => where(x).forEach(({ el, to }) => (el.style.transform = `translateX(${to}px)`));
    const passed = (days: number) => flushSync(() => pass.current(days));
    const rest = () => {
      [axis, last] = ["", 0];
      if (!sliding.current) return;
      const { width, home } = (sizes = measure());
      const by = restAt(off, speed, width);
      const to = home + by * width;
      stop = glide(where(to), () => {
        if (by) passed(by);
        put(home);
        [off, speed, named, sliding.current, stop] = [0, 0, 0, false, null];
        // The accounts are asked again once the days have lain still a moment, not in the frame they come to rest in; a hand that moves them again first puts it off.
        idle = window.setTimeout(() => void refreshNow.current(), 90);
      });
    };
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || !(e.target as HTMLElement).closest(".cal-grid")) return;
      const across = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      // A movement keeps the direction it began in: one that began up or down never moves the days, and one that began sideways never scrolls the hours.
      window.clearTimeout(idle);
      idle = window.setTimeout(rest, 90);
      axis ||= Math.abs(across) > Math.abs(e.shiftKey ? 0 : e.deltaY) ? "x" : "y";
      if (axis === "y") return;
      e.preventDefault();
      // Measured once as a movement begins, not at each step of it.
      if (!sliding.current || !sizes.width) sizes = measure();
      const { width, home } = sizes;
      if (!width) return;
      // Caught while still coming to rest: it goes on from where it is drawn.
      if (stop) (stop(), (stop = null), (off = -new DOMMatrixReadOnly(getComputedStyle(rows()[0]).transform).m41 - home));
      sliding.current = true;
      off += across;
      speed = last ? 0.6 * speed + (0.4 * across) / Math.min(50, Math.max(8, e.timeStamp - last)) : across / 16;
      last = e.timeStamp;
      // The month named above follows each day as it is half passed. Each whole day passed, the days drawn begin a day on and the rows are put back
      // by as much, so nothing is seen to jump: a day at a time, the one new day is all there is to draw (many at once held a frame up).
      const [days, whole] = [Math.round(off / width), Math.trunc(off / width)];
      if (days !== named) tellMonth.current(addDays(range.current.from, (named = days), range.current.zone));
      if (whole) ((off -= whole * width), (named = 0), passed(whole));
      put(home + off);
    };
    mainEl.addEventListener("wheel", wheel, { passive: false });
    return () => (mainEl.removeEventListener("wheel", wheel), window.clearTimeout(idle), stop?.());
  }, [mainEl]);
  useEffect(() => {
    if (!current || beside) return setPin(null);
    setPin(current.all_day ? instant(Date.parse(current.start), zone) : Date.parse(current.start));
  }, [current?.key, current?.start, beside, zone]);

  // Who a guest could be is read out of the kept events when an event is opened, not on every refresh.
  const opened = !!selected;
  useEffect(() => {
    if (opened) void runCalendar<{ people: { email: string; name: string }[] }>("calendar.people").then((r) => setMet(r.people), () => undefined);
  }, [opened]);

  // For a date of a repeating invitation: my answer to the series, shown while "All events" is chosen.
  const [seriesReply, setSeriesReply] = useState<string | null>(null);
  // The open event's notes as formatted text, as Rust read them; they belong to one event and one wording of its notes.
  const [richOf, setRich] = useState<{ key: string; of: string; blocks: CalBlock[]; source?: string } | null>(null);
  // Just edited, the notes show as they last read until they are read again: never as their source.
  const rich = richOf && panel && richOf.key === panel.key && panel.description ? richOf.blocks : [];
  // For a date of a series: the series' own guests and notes, which is what "All events" shows and changes.
  const [wholeOf, setWhole] = useState<{ key: string; guests: CalEvent["guests"]; added: string[]; description: string; rich: CalBlock[]; source?: string } | null>(null);
  useEffect(() => {
    setSeriesReply(null);
    if (!current || selected === DRAFT || (!current.series && !current.description)) return;
    let stale = false;
    void runCalendar<{ series_reply: string | null; held_scope: Scope | null; rich: CalBlock[]; source?: string; whole: { guests: CalEvent["guests"]; added: string[]; description: string; rich: CalBlock[]; source?: string } | null }>("calendar.event.get", { key: current.key }).then((r) => {
      if (stale) return;
      setWhole(r.whole ? { key: current.key, ...r.whole } : null);
      setRich({ key: current.key, of: current.description, blocks: r.rich ?? [], source: r.source });
      setSeriesReply(r.series_reply);
      // Unsent changes made for all events: the panel opens on "All events", which is what "Send update" sends.
      if (r.held_scope === "all") setScope("all");
    }, () => undefined);
    return () => void (stale = true);
  }, [current?.key, current?.reply, current?.queued, current?.pending, current?.description, current?.guests.map((g) => g.email + g.optional).join()]);

  const select = (key: string | null) => {
    // Where the day of the event being opened stands now: if the panel leaves room for fewer days, the week eases from there.
    const opened = key === DRAFT ? draft : events.find((e) => e.key === key);
    const column = opened && mainEl?.querySelector<HTMLElement>(`[data-day="${dayStart(opened.all_day ? instant(Date.parse(opened.start), zone) : Date.parse(opened.start), zone)}"]`);
    held.current = column ? { day: column.dataset.day!, left: column.getBoundingClientRect().left, at: performance.now() } : null;
    setSelected(key);
    setScope("this");
    setDeleting(false);
    setNoteAsk(null);
    // A new event with something typed in it is parked, never thrown away, by anything done here: it stays on the week as a dashed card, a click away,
    // whatever else is opened or closed. Only Discard in its own panel, or its being sent, ends it (`discard`, `create`).
    if (key !== DRAFT && !typed) setDraft(null);
  };

  /** A draft's id is chosen when it is opened: however often it is sent, it is one event. */
  const draftId = useRef(unsavedId);
  /** The draft, while something has been put in it. */
  const typed = draft && (draft.title || draft.location || draft.description || draft.guests.length || draft.want_meeting || draft.repeat) ? draft : null;
  const madeAt = useRef(0);
  const [sending, setSending] = useState(false);
  const startDraft = (start: string, end: string, guest?: string, allDay = false) => {
    // The second click of a double click on "Send invite" lands on the grid the panel just uncovered: it is not a new event.
    if (Date.now() - madeAt.current < 600) return;
    const home = status?.calendars.find((c) => c.default) ?? status?.calendars[0];
    if (!home) return;
    const member = members.find((m) => m.member === guest);
    const invited = guest ? [{ email: guest, name: member?.name ?? "", optional: false, reply: "needsAction" }] : [];
    // There is one new event at a time, and one with something typed in it is not thrown away for another: it is given the new time,
    // and a teammate dropped on the week joins its guests.
    if (typed) return setDraft({ ...typed, start, end, all_day: allDay, guests: [...typed.guests, ...invited.filter((g) => !typed.guests.some((x) => x.email === g.email))] }), setSelected(DRAFT);
    // A new draft has no earlier hours: the ones remembered for the draft before it are not its own.
    hours.delete(DRAFT);
    setDraft({
      key: DRAFT, account: home.account, calendar: home.id, id: DRAFT, uid: "", title: "", start, end, all_day: allDay, zone, location: "", description: "",
      guests: invited,
      organizer: "", mine: true, guests_can_invite: false, reply: "", meeting: null, want_meeting: false, repeat: null, series: null, link: "", pending: false, unsent: false, changes: [], added: [], queued: false, error: null, note: null,
    });
    draftId.current = unsavedId = crypto.randomUUID().replace(/-/g, "");
    setSelected(DRAFT);
  };

  /** Do something to the calendar, show what it left, and send it on if it is not being held. */
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const [refused, setRefused] = useState(0);
  const act = (name: string, args: Record<string, unknown>, send = true): Promise<CalEvent | null> => {
    // One after another, so a send never overtakes the edit made just before it.
    const run = last.current.then(async () => {
      try {
        const done = await runCalendar<{ event?: CalEvent | null }>(name, args);
        await refresh();
        if (send && !done.event?.pending && !done.event?.unsent) syncCalendar();
        return done.event ?? null;
      } catch (e) {
        fail(e);
        // What was typed was not taken: the fields show what the event has again.
        setRefused((n) => n + 1);
        return null;
      }
    });
    last.current = run;
    return run;
  };

  // Every press is passed on: the latest answer is the one that is sent.
  const reply = (answer: "yes" | "no" | "maybe") => current && act("calendar.event.reply", { key: current.key, scope, reply: answer });

  const change = (fields: Record<string, unknown>) => {
    if (selected === DRAFT && draft) {
      const { meeting, repeat, ...rest } = fields;
      return setDraft({ ...draft, ...(rest as Partial<CalEvent>), ...(meeting === undefined ? {} : { want_meeting: !!meeting }), ...(repeat === undefined ? {} : { repeat: (repeat as string) || null }) });
    }
    // "All events" shows the series' guests: the list just given is shown at once, so the next change starts from it and not from the one before.
    if (current && scope === "all" && fields.guests && wholeOf?.key === current.key) {
      // Who she types into the series' list is hers to take back from it, as Rust says again when the event is next read.
      const list = fields.guests as CalEvent["guests"];
      setWhole({ ...wholeOf, guests: list, added: [...wholeOf.added, ...list.filter((g) => !wholeOf.guests.some((x) => x.email === g.email)).map((g) => g.email)] });
    }
    // Handed back, so a field can tell a change that was refused (null) from one that was taken.
    if (current) return act("calendar.event.update", { key: current.key, scope, ...fields });
  };
  /** The event last made here: a crowded slot shows it rather than putting it behind "+N" at once. */
  const [fresh, setFresh] = useState<string | null>(null);
  const creating = useRef(false);
  const create = async () => {
    if (!draft || creating.current) return;
    creating.current = true;
    // On its way: coming back to the calendar meanwhile does not offer it to be sent again.
    unsaved = null;
    setSending(true);
    const made = await act("calendar.event.create", {
      id: draftId.current, account: draft.account, calendar: draft.calendar, title: draft.title, start: draft.start, end: draft.end, all_day: draft.all_day, zone: draft.zone, location: draft.location,
      description: draft.description, guests: draft.guests, meeting: draft.want_meeting, repeat: draft.repeat ?? "", send: true,
    });
    creating.current = false;
    setSending(false);
    // Made: it is no longer a new event to come back to, even if the calendar was left meanwhile.
    // Not made: it is, under the id it was tried with.
    unsaved = made ? null : draft;
    if (made) (madeAt.current = Date.now()), setFresh(`${made.calendar} ${Date.parse(made.start)} ${made.title}`), select(null), setDraft(null);
  };
  /** Discard, in the new event's own panel: the one way, short of sending it, that what was typed goes. */
  const discard = () => (select(null), setDraft(null));
  /** Delete. With guests who were told of it, the panel asks first, once: `notify` is the answer. */
  const settle = (undo = false) => {
    const was = gone.current;
    if (!was) return;
    window.clearTimeout(was.timer);
    gone.current = null;
    if (undo) return setHidden(null);
    void act("calendar.event.delete", was.args).then(() => gone.current || setHidden(null));
  };
  /** The latest drag on the week, for a few seconds: Undo puts the event back where it was, as one change. */
  /** N found no event still to come: said for a moment. */
  const [nothingNext, setNothingNext] = useState(false);
  const [moved, setMoved] = useState<{ key: string; title: string; start: string; end: string } | null>(null);
  const movedTimer = useRef(0);
  const move = async (e: CalEvent, shift: { zone: string; start?: number; end?: number }) => {
    window.clearTimeout(movedTimer.current);
    setMoved(null);
    const done = await act("calendar.event.update", { key: e.key, scope: "this", shift });
    if (!done || (done.start === e.start && done.end === e.end)) return;
    setMoved({ key: done.key, title: e.title || "(No title)", start: e.start, end: e.end });
    movedTimer.current = window.setTimeout(() => setMoved(null), 5000);
  };
  const unmove = () => {
    if (!moved) return;
    window.clearTimeout(movedTimer.current);
    setMoved(null);
    void act("calendar.event.update", { key: moved.key, scope: "this", start: moved.start, end: moved.end });
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;
  useEffect(() => () => settleRef.current(), []);
  const removing = useRef(false);
  /** When the panel last closed on a delete: the second click of a double click then lands on the week, and is not a new event. */
  const goneAt = useRef(0);
  const picked = useRef(selected);
  picked.current = selected;
  /** An event whose Delete was chosen from its menu: deleted as from its panel, once it is the open one. */
  const [toDelete, setToDelete] = useState<string | null>(null);
  const remove = async (notify?: boolean) => {
    if (!current || selected === DRAFT) return select(null);
    // A second click on Delete or on its answer, while the first is at work or waiting for Undo, is the same delete.
    if (removing.current || gone.current?.args.key === current.key) return;
    // "All events" reaches the guests of the series, whatever this date's own guest list.
    let told = false;
    if (notify === undefined && scope === "all" && current.series) {
      removing.current = true;
      told = (await runCalendar<{ series_guests: boolean }>("calendar.event.get", { key: current.key }).catch(() => null))?.series_guests ?? false;
      removing.current = false;
      // Another event was opened meanwhile: the question would be about that one.
      if (picked.current !== selected) return;
    }
    if (notify === undefined && !current.unsent && (told || current.guests.length > 0 || current.changes.includes("guests"))) return setDeleting(true);
    if (notify === undefined) {
      // No guest to tell: it goes from the screen now and to the provider a few seconds later, unless undone.
      // One Undo, for the latest delete: the one before it is sent now, and the line names the one it brings back.
      settle();
      const args = { key: current.key, scope, notify: true };
      const hide = { title: current.title || "(No title)", ...(scope === "all" && current.series ? { series: current.series } : { key: current.key }) };
      gone.current = { args, timer: window.setTimeout(settle, 5000) };
      setHidden(hide);
      goneAt.current = Date.now();
      return select(null);
    }
    removing.current = true;
    await act("calendar.event.delete", { key: current.key, scope, notify });
    removing.current = false;
    goneAt.current = Date.now();
    select(null);
  };
  // Asked once, on the draw the choice itself causes, and then forgotten: nothing is left to act on a later draw.
  useEffect(() => {
    if (!toDelete) return;
    setToDelete(null);
    if (current?.key === toDelete) void remove();
  }, [toDelete]);
  const note = async (shared = false) => {
    if (!current) return;
    try {
      const done = await runCalendar<{ path: string | null; message?: string }>("calendar.note", { key: current.key, zone, shared });
      setNoteAsk(done.path ? null : (done.message ?? null));
      if (done.path) onOpen(done.path);
    } catch (e) {
      fail(e);
    }
  };
  // A sign-in left unfinished in the browser can be started again at once: the newer one takes the older one's place.
  const attempt = useRef(0);
  const began = useRef(0);
  // Leaving the calendar ends a sign-in still waiting in the browser, and closes the address it was to come back to.
  useEffect(() => () => void (attempt.current && runCalendar("calendar.account.cancel", {}).catch(() => {})), []);
  const connect = async (provider: "google" | "microsoft") => {
    // A double click is one sign-in and one browser tab; starting again is a click a moment later.
    if (Date.now() - began.current < 1000) return;
    began.current = Date.now();
    const mine = ++attempt.current;
    setConnecting(provider);
    try {
      await runCalendar("calendar.account.add", { provider });
      // Signed in: the waiting ends now, not once the new account's calendars have been read.
      if (mine === attempt.current) setConnecting(null);
      await refresh();
    } catch (e) {
      if (mine === attempt.current) fail(e), setConnecting(null);
    }
  };
  /** Gives up a sign-in left in the browser, and closes the address it was to come back to. */
  const cancelConnect = () => {
    attempt.current++;
    began.current = 0;
    setConnecting(null);
    void runCalendar("calendar.account.cancel", {}).catch(() => {});
  };
  const findTime = async (minutes: number) => {
    const emails = [...people, ...members.filter((m) => shownMembers.includes(m.member)).map((m) => m.member)];
    setSlots({ minutes, found: null, unknown: [] });
    try {
      const done = await runCalendar<{ slots: CalSlot[]; unknown: string[] }>("calendar.find_time", { emails, minutes, zone });
      setSlots({ minutes, found: done.slots, unknown: done.unknown });
    } catch (e) {
      fail(e);
      setSlots(null);
    }
  };
  const addPerson = () => {
    const email = person.trim().toLowerCase();
    setPerson("");
    if (!email.includes("@") || people.includes(email)) return;
    const next = [...people, email];
    setPeople(next);
    keep("people", JSON.stringify(next));
  };

  /** Mod-Enter: the field being typed in is taken first, then the draft or the pending change is sent. */
  const submit = useRef<() => void>(() => undefined);
  submit.current = async () => {
    if (selected === DRAFT) return void create();
    if (!current) return;
    await last.current;
    const { event } = await runCalendar<{ event: CalEvent | null }>("calendar.event.get", { key: current.key });
    if (event?.pending || event?.unsent) void act("calendar.event.send", { key: event.key, notify: true });
  };

  /** The last press or focus was outside the calendar (the assistant, a tab, the sidebar). */
  const away = useRef(false);
  // Keys act on the calendar only while nothing is being typed.
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e) => {
    const typing = e.target instanceof HTMLElement && (e.target.closest("input, textarea, select, [contenteditable]") || !e.target.closest(".calendar, body"));
    // Sending and Escape are the calendar's only from inside it or with nothing focused: on a field, a button or a tab outside (the assistant), they are theirs.
    // A button pressed out there keeps no focus on macOS, so the last press or focus says where the person is.
    // A field that kept what was typed and left the page with this very key (the notes) says nothing of where it was either.
    const bare = e.target === document.body || e.target === document.documentElement || (e.target instanceof Node && !e.target.isConnected);
    const outside = bare ? away.current : !(e.target instanceof Element && e.target.closest(".calendar"));
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      if (outside) return;
      (document.activeElement as HTMLElement | null)?.blur();
      setTimeout(() => submit.current(), 0);
      return e.preventDefault();
    }
    // Escape in a field of the calendar leaves the field; pressed in the assistant beside it, it is the assistant's.
    if (e.key === "Escape" && (e.defaultPrevented || outside)) return;
    // Escape in a field leaves the field and nothing more (the event's own fields give up what was typed themselves); pressed again, it closes the event.
    if (e.key === "Escape" && typing) return (document.activeElement as HTMLElement | null)?.blur();
    if (e.key === "Escape" && dayOpen && !selected) return setDayOpen(false);
    if (e.key === "Escape" && (deleting || noteAsk)) return (setDeleting(false), setNoteAsk(null));
    if (e.key === "Escape" && selected) return select(null);
    if (!typing && (e.metaKey || e.ctrlKey) && e.key === "z" && gone.current) return (e.preventDefault(), settle(true));
    if (!typing && (e.metaKey || e.ctrlKey) && e.key === "z" && moved) return (e.preventDefault(), unmove());
    if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".palette, [role=dialog]")) return;
    const step = turnBy;
    if (/^[1-9]$/.test(e.key)) (setCount(Number(e.key)), keep("days", e.key));
    else if (e.key === "t") setAnchor(Date.now());
    else if (e.key === "j" || e.key === "ArrowRight") step(1);
    else if (e.key === "k" || e.key === "ArrowLeft") step(-1);
    else if (e.key === "c") {
      const start = Math.ceil(Date.now() / 1_800_000) * 1_800_000;
      startDraft(stamp(start), stamp(start + 1_800_000));
    } else if (e.key === "f") void findTime(30);
    else if (current && selected !== DRAFT && e.key === "o") void note();
    else if (current && selected !== DRAFT && current.mine && e.key === "Backspace") deleting || void remove();
    else if (e.key === "?") {
      // The shortcuts are listed beside the week, where an open event would be.
      if (selected === DRAFT) return;
      select(null);
      setDayOpen(true);
      // Under a long day of events: brought into view once the side is drawn.
      window.setTimeout(() => rootEl?.querySelector(".cal-keys")?.scrollIntoView({ block: "end" }), 200);
    } else if (e.key === "n" && !(current && !current.mine && selected !== DRAFT)) {
      // As a stray click: nothing while a new event with something typed in it is open.
      if (selected === DRAFT && typed) return;
      // The next event from now, among those on this device; on an invitation N stays the answer "No".
      // The next event with hours, wherever it is in the copy kept on this device, not only in the days shown: Rust finds it.
      void runCalendar<{ event: CalEvent | null }>("calendar.next", {}).then(({ event: next }) => {
        if (!next) return setNothingNext(true), void window.setTimeout(() => setNothingNext(false), 3000);
        setEvents((old) => (old.some((x) => x.key === next.key) ? old : [...old, next]));
        goTo(dayStart(Date.parse(next.start), zone));
        select(next.key);
      });
    } else if (current && !current.mine && "ynm".includes(e.key)) void reply(({ y: "yes", n: "no", m: "maybe" } as const)[e.key as "y" | "n" | "m"]);
    else return;
    e.preventDefault();
  };
  // One Cmd+Z takes back one thing: while an event deleted or moved can still be taken back, the key is the calendar's and a moved note waits.
  const undoable = useRef<() => boolean>(() => false);
  undoable.current = () => Boolean(gone.current || moved);
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    ownUndo(() => undoable.current());
    // The app's menu hangs off the page, not the calendar: a press in it belongs to whoever opened it.
    const where = (e: Event) => e.target instanceof Element && e.target.closest(".context-menu") ? undefined : (away.current = !(e.target instanceof Element && e.target.closest(".calendar")));
    window.addEventListener("keydown", on);
    window.addEventListener("pointerdown", where, true);
    window.addEventListener("focusin", where, true);
    return () => (ownUndo(null), window.removeEventListener("keydown", on), window.removeEventListener("pointerdown", where, true), window.removeEventListener("focusin", where, true));
  }, []);

  if (!status) return <div className="calendar" />;
  const whole = scope === "all" && panel?.series && wholeOf?.key === panel.key && selected !== DRAFT ? wholeOf : null;
  const available = status.available;
  // Only the services this build can sign in to are offered; one that cannot is not shown at all.
  const offered = ([["google", "Google Calendar"], ["microsoft", "Microsoft 365"]] as ["google" | "microsoft", string][]).filter(([id]) => available[id]);
  const signing = (
    <div className="cal-signing" role="status">
      <span>Waiting for sign-in…</span>
      <button className="cal-pick" title="Stop waiting for this sign-in" onClick={cancelConnect}>Cancel</button>
    </div>
  );
  const connectors = connecting ? signing : offered.length ? (
    offered.map(([id, name]) => (
      <button key={id} className="cal-button" onClick={() => void connect(id)}>
        <Icon name="plus" size={14} /> {name}
      </button>
    ))
  ) : null;
  if (!status.accounts.length) {
    return (
      <div className="calendar cal-empty">
        <Icon name="calendar" size={28} />
        <h2>Calendar</h2>
        {connectors ? (
          <>
            <p>Connect a calendar to see your week, invite people and book time with your team.</p>
            <div>{connectors}</div>
          </>
        ) : (
          <p>This build of Lokus cannot connect a calendar yet.</p>
        )}
        {available.stand_in && <small>Development: a local stand-in answers, not the real services.</small>}
      </div>
    );
  }

  const waiting = status.waiting.length;
  // The month named is the first day's, however many days fit: a week from Sunday Nov 29 is November at every width.
  const syncNote = `${offline ? "Offline" : status.synced ? `Synced ${clock(status.synced, zone)}` : "Not synced yet"}${waiting > 0 ? ` · ${waiting} waiting to be sent` : ""}`;
  /** The same in few words, for the bar: the whole of it is in the tooltip. */
  const syncShort = waiting > 0 ? `${offline ? "Offline · " : ""}${waiting} waiting` : offline ? "Offline" : status.synced ? `Synced ${clock(status.synced, zone)}` : "Not synced";
  const dayNames = (n: number) => (n === 7 ? "Week" : n === 1 ? "Day" : `${n} days`);
  /** What is shown, said truthfully: "Week" only for a whole week that was asked for. */
  const shownName = dayNames(count);
  const goTo = (day: number) => setAnchor(day + 12 * 3_600_000);
  const sideShown = sideFits && side;
  const toggleSide = () => (setSide(!side), keep("side", side ? "0" : "1"));
  const today = dayStart(Date.now(), zone);
  /** An event's own menu, on a right-click. Delete asks what the panel's Delete asks. */
  const eventMenu = (key: string, at: { x: number; y: number }) => {
    const e = events.find((x) => x.key === key);
    if (!e) return;
    showContextMenu(at, e.title || "(No title)", [{ id: "open", label: "Open" }, ...(e.link ? [{ id: "copy", label: "Copy link" }] : []), ...(e.mine ? [null, { id: "delete", label: "Delete", danger: true }] : [])], {
      valid: () => Boolean(rootEl?.isConnected),
      subscribe: () => () => undefined,
      restoreFocus: () => undefined,
      run: (id) => {
        if (id === "copy") return void navigator.clipboard.writeText(e.link).then(() => onNotice("Link copied."), fail);
        select(key);
        if (id === "delete") setToDelete(key);
      },
    });
  };
  const calendarMenu = (el: HTMLElement, c: CalStatus["calendars"][number]) =>
    pickMenu(el, c.name, [...(c.default ? [] : [["default", "Make default"] as [string, string], null]), [c.hidden ? "show" : "hide", c.hidden ? "Show" : "Hide"], null, ...COLORS.map(([hex, name]): [string, string] => [hex, name])], c.color, (id) =>
      void act("calendar.calendars.set", { account: c.account, calendar: c.id, ...(id === "default" ? { default: true } : id === "hide" || id === "show" ? { hidden: id === "hide" } : { color: id }) }, false),
      { swatches: Object.fromEntries(COLORS.map(([hex]) => [hex, hex])) },
    );

  const idle = (
    <aside className={`cal-panel cal-idle${wide ? "" : " over"}`} aria-label="Today">
      <header className="cal-panel-bar">
        <b>Today</b>
        <small>{new Date().toLocaleDateString([], { timeZone: zone, weekday: "long", day: "numeric", month: "long" })}</small>
        {!wide && (
          <button className="cal-icon" title={`Close (${formatKeys("Escape")})`} onClick={() => setDayOpen(false)}>
            <Icon name="close" size={14} />
          </button>
        )}
      </header>
      <div className="cal-panel-body">
        <section className="cal-group">
          {briefing.events.length === 0 && <p className="cal-none">Nothing on the calendar today.</p>}
          {briefing.events.map((e) => (
            <button key={e.key} className="cal-item" style={{ "--c": colorOf(e) } as React.CSSProperties} title={e.title} onClick={() => (goTo(today), select(e.key), setDayOpen(false))}>
              <time>{e.all_day ? "All day" : clock(e.start, zone)}</time>
              <i />
              <span>
                <b>{e.title || "(No title)"}</b>
                <small>{[e.all_day ? "" : span(e.start, e.end), e.guests.length ? `${e.guests.length} ${e.guests.length === 1 ? "guest" : "guests"}` : "", e.meeting ? (e.meeting.kind === "teams" ? "Teams" : "Meet") : ""].filter(Boolean).join(" · ")}</small>
              </span>
            </button>
          ))}
          {briefing.events.length > 0 && <p className="cal-none">{briefing.text.split("\n")[0].replace(/^[^:]*: /, "").replace(/^./, (c) => c.toUpperCase())}</p>}
        </section>
        <section className="cal-group cal-keys">
          <h3>Shortcuts</h3>
          {(
            [
              ["New event", "C"],
              ["Find a time", "F"],
              ["Go to today", "T"],
              ["Earlier, later", "K  J  ←  →"],
              ["Next event", "N"],
              ["Days shown", "1 – 9"],
              ["Send invite or update", formatKeys("Mod-Enter")],
              ["Meeting note", "O"],
              ["These shortcuts", "?"],
            ] as const
          ).map(([name, key]) => (
            <div key={name}>
              <span>{name}</span>
              <kbd>{key}</kbd>
            </div>
          ))}
        </section>
      </div>
    </aside>
  );

  return (
    <div className="calendar" ref={setRootEl} style={{ "--cal-side-wide": `${sideNow}px`, "--cal-panel-wide": `${panelNow}px` } as React.CSSProperties}>
      <aside className={`cal-side${sideShown ? "" : " away"}`} aria-hidden={!sideShown} aria-label="Calendars">
        <MiniMonth zone={zone} shown={days} onPick={goTo} />
        <div className="cal-edge" role="separator" aria-orientation="vertical" aria-label="Resize the calendar list" title="Drag to resize. Double-click to put back." {...resize("side")} />
        <div className="cal-side-scroll">
          {status.accounts.map((a) => (
            <section key={a.id} className="cal-account">
              <div className="cal-account-name">
                <span title={`${a.name ? `${a.name} · ` : ""}${a.email}`}>{a.email}</span>
                <button className="cal-icon" title="Disconnect this account" onClick={() => void act("calendar.account.remove", { account: a.id }, false)}>
                  <Icon name="close" size={12} />
                </button>
              </div>
              {!a.signed_in && (
                <button className="cal-button cal-signin" disabled={!!connecting} title={`Signed out of ${a.email}. Sign in again in your browser.`} onClick={() => void connect(a.provider)}>
                  Sign in again
                </button>
              )}
              {status.calendars
                .filter((c) => c.account === a.id)
                .map((c) => (
                  <div key={c.id} className={`cal-calendar${c.hidden ? " off" : ""}`} onContextMenu={(ev) => (ev.preventDefault(), calendarMenu(ev.currentTarget, c))}>
                    <button className="cal-check" role="checkbox" aria-checked={!c.hidden} aria-label={`Show ${c.name}`} style={{ "--c": c.color } as React.CSSProperties} title={c.hidden ? "Show" : "Hide"} onClick={() => void act("calendar.calendars.set", { account: a.id, calendar: c.id, hidden: !c.hidden }, false)}>
                      {!c.hidden && <Icon name="check" size={10} />}
                    </button>
                    {/* The account's own calendar is named after it; its name is already written above. */}
                    <span title={c.name === a.email || c.name === a.name ? `My calendar (${a.email})` : c.name}>{c.name === a.email || c.name === a.name ? "My calendar" : c.name}</span>
                    {c.default && <small>Default</small>}
                    <button className="cal-icon" title="Default, colour, hide" aria-haspopup="menu" onClick={(ev) => calendarMenu(ev.currentTarget, c)}>
                      <Icon name="more" size={14} />
                    </button>
                  </div>
                ))}
            </section>
          ))}
          {connecting ? (
            signing
          ) : offered.length === 1 ? (
            <button className="cal-pick" title={`Add a ${offered[0][1]} account`} onClick={() => void connect(offered[0][0])}>
              <Icon name="plus" size={14} />
              <span>Add calendar account</span>
            </button>
          ) : offered.length ? (
            <Pick
              actions
              icon="plus"
              value=""
              label="Add calendar account"
              title="Add calendar account"
              options={offered}
              onChange={(provider) => void connect(provider as "google" | "microsoft")}
            />
          ) : null}

          {members.length > 0 && (
            <section>
              <h3>Team</h3>
              {members.map((m) => (
                <button
                  key={m.member}
                  className={`cal-person${shownMembers.includes(m.member) ? " on" : ""}`}
                  draggable={!m.emails.some((e) => mine.has(e))}
                  aria-pressed={shownMembers.includes(m.member)}
                  title={`${m.member}\nClick to show when they are busy. Drag onto the week to book time with them.`}
                  onDragStart={(ev) => ev.dataTransfer.setData("text/lokus-guest", m.member)}
                  onClick={() => setShownMembers((s) => (s.includes(m.member) ? s.filter((x) => x !== m.member) : [...s, m.member]))}
                >
                  <span>{m.name || m.member}</span>
                  <small>
                    {m.emails.some((e) => mine.has(e)) ? "You · " : ""}
                    {age(m.age_minutes)}
                  </small>
                </button>
              ))}
            </section>
          )}

          <section>
            <h3>Colleagues</h3>
            {people.map((email) => {
              const found = busy.find((b) => b.email === email);
              return (
                <div key={email} className="cal-person on" title={found && !found.known ? `${email}\nTheir calendar is not visible to you.` : email}>
                  <span className={found && !found.known ? "unknown" : ""}>{email}</span>
                  <button className="cal-icon" title="Stop showing" onClick={() => (setPeople(people.filter((p) => p !== email)), keep("people", JSON.stringify(people.filter((p) => p !== email))))}>
                    <Icon name="close" size={12} />
                  </button>
                </div>
              );
            })}
            <input className="cal-add" autoCorrect="off" autoCapitalize="off" autoComplete="off" spellCheck={false} value={person} placeholder="Add a colleague by email" title="Show a colleague's busy times" aria-label="Show a colleague's busy times" onChange={(e) => setPerson(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addPerson()} onBlur={addPerson} />
          </section>

          <button className="cal-pick" onClick={() => void findTime(slots?.minutes ?? 30)}>
            <Icon name="search" size={14} />
            <span>Find a time</span>
            <kbd>F</kbd>
          </button>
          {slots && (
            <div className="cal-slots">
              <div className="segmented">
                {[30, 45, 60].map((m) => (
                  <button key={m} className={slots.minutes === m ? "active" : ""} onClick={() => void findTime(m)}>
                    {m} min
                  </button>
                ))}
                <button className="cal-icon" title="Close" onClick={() => setSlots(null)}>
                  <Icon name="close" size={12} />
                </button>
              </div>
              {slots.found === null && <small>Looking…</small>}
              {slots.found?.length === 0 && <small>Nobody is free together this week.</small>}
              {/* Whole rows only: as many as the window has room for, the rest by scrolling. */}
              <div
                className="cal-slot-list"
                ref={(el) => {
                  const side = el?.closest<HTMLElement>(".cal-side-scroll");
                  if (!el || !side) return;
                  const rows = Math.max(2, Math.min(6, Math.floor((side.clientHeight - 96) / 30)));
                  el.style.maxHeight = `${rows * 30 - 2}px`;
                  // Brought into view once for each list found, down to the end of the side.
                  const found = String(el.childElementCount);
                  if (el.dataset.found !== found) side.scrollTop = side.scrollHeight;
                  el.dataset.found = found;
                }}
              >
              {slots.found?.map((s) => (
                <button key={s.start} title={s.local} onClick={() => (setAnchor(Date.parse(s.start)), startDraft(s.start, s.end), setDraft((d) => d && { ...d, guests: [...d.guests, ...[...people, ...shownMembers].filter((email) => !d.guests.some((g) => g.email === email)).map((email) => ({ email, name: "", optional: false, reply: "needsAction" }))] }))}>
                  {s.local}
                </button>
              ))}
              </div>
              {slots.unknown.length > 0 && <small>Could not see: {slots.unknown.join(", ")}</small>}
            </div>
          )}
          {available.stand_in && <small className="cal-standin">Development: a local stand-in answers, not the real services.</small>}
        </div>
      </aside>

      <section className="cal-main" ref={setMainEl}>
        <header className="cal-bar">
          <Month day={days[0]} zone={zone} tight={tight} tell={tellMonth} />
          <span className="cal-spacer" />
          {tight >= 2 && !waiting && !offline ? (
            <span className={`cal-sync${offline || waiting ? " waiting" : ""}`} role="status" tabIndex={0} title={syncNote} aria-label={syncNote} />
          ) : (
            <small className={`cal-status${offline || waiting ? " waiting" : ""}`} role="status" title={syncNote}>
              {syncShort}
            </small>
          )}
          {!wide && !current && (
            <button className="cal-icon" title={dayOpen ? "Hide today's events and shortcuts" : "Show today's events and shortcuts"} aria-pressed={dayOpen} onClick={() => setDayOpen(!dayOpen)}>
              <Icon name="overview" size={16} />
            </button>
          )}
          <button className="cal-icon" title={!sideFits ? "The month and the calendar list need a wider window" : sideShown ? "Hide the month and the calendar list" : "Show the month and the calendar list"} aria-pressed={sideShown} disabled={!sideFits} onClick={toggleSide}>
            <Icon name="calendar" size={16} />
          </button>
          <Pick
            outlined
            value={String(count)}
            label={shownName}
            title={fit < count ? `Days shown (press 1 to 9). ${dayNames(count)} is chosen; ${fit} fit in this window.` : "Days shown (press 1 to 9)"}
            options={[...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n): [string, string] => [String(n), `${dayNames(n)}`]), ...(tight >= 3 ? [null, ["today", "Go to today"] as [string, string]] : [])]}
            onChange={(v) => (v === "today" ? setAnchor(Date.now()) : (setCount(Number(v)), keep("days", v)))}
          />
          <ZonePick outlined value={zone} label={offsetName(zone)} title={`Time zone: ${zone.replace(/_/g, " ")}`} onChange={(v) => (setZone(v), keep("zone", v))} />
          {tight < 3 && (
            <button className="cal-button" title="Go to today (T)" onClick={() => setAnchor(Date.now())}>
              Today
            </button>
          )}
          <span className="cal-steps">
            <button className="cal-icon" title="Earlier (K)" onClick={() => turnBy(-1)}>
              <Icon name="back" size={16} />
            </button>
            <button className="cal-icon" title="Later (J)" onClick={() => turnBy(1)}>
              <Icon name="chevron" size={16} />
            </button>
          </span>
          <button className="primary" title="New event (C)" aria-label="New event" onClick={() => keys.current(new KeyboardEvent("keydown", { key: "c" }))}>
            {tight >= 2 ? <Icon name="plus" size={16} /> : "New"}
            {!tight && <kbd>C</kbd>}
          </button>
        </header>
        {hidden && (
          <div className="cal-undo timed" title="Undo is offered for 5 seconds" role="status">
            <span>Deleted “{hidden.title}”</span>
            <button className="link" onClick={() => settle(true)}>
              Undo <kbd>{formatKeys("Mod-Z")}</kbd>
            </button>
            <small>5 s</small>
          </div>
        )}
        {nothingNext && !hidden && !moved && (
          <div className="cal-undo" role="status">
            <span>No event coming up</span>
          </div>
        )}
        {moved && !hidden && (
          <div className="cal-undo timed" title="Undo is offered for 5 seconds" role="status">
            <span>Moved “{moved.title}”</span>
            <button className="link" onClick={unmove}>
              Undo <kbd>{formatKeys("Mod-Z")}</kbd>
            </button>
            <small>5 s</small>
          </div>
        )}
        <Grid days={strip} lead={fit} ring={ring} seen={fit} zone={zone} zoneLabel={offsetName(zone, days[0])} events={shown} selected={selected} fresh={fresh} overlays={overlays} colorOf={colorOf} onSelect={select} onMenu={eventMenu} onNew={(...at) => Date.now() - goneAt.current > 500 && startDraft(...at)} onBlank={() => void ((selected === DRAFT && typed) || select(null))} onMove={(e, shift) => void move(e, shift)} />
      </section>

      {(panel ? beside : wide) && <div className="cal-edge panel" role="separator" aria-orientation="vertical" aria-label="Resize the event" title="Drag to resize. Double-click to put back." {...resize("panel")} />}
      {panel ? (
        <EventPanel
          refused={refused}
          rich={whole ? whole.rich : rich}
          source={whole ? whole.source : rich.length ? richOf?.source : undefined}
          people={guestOffers}
          key={panel.key}
          event={whole ? { ...panel, guests: whole.guests, added: whole.added, description: whole.description } : panel}
          leaving={!current}
          seriesReply={seriesReply}
          draft={panel.key === DRAFT || selected === DRAFT}
          accounts={status.accounts}
          calendars={status.calendars}
          zone={zone}
          scope={scope}
          onScope={setScope}
          onChange={change}
          onCreate={() => void create()}
          sending={sending}
          onRetry={() => void act("calendar.event.retry", { key: panel.key })}
          onSend={(notify) => void act("calendar.event.send", { key: panel.key, notify })}
          onDiscard={() => (panel.key === DRAFT ? discard() : void act("calendar.event.discard", { key: panel.key }, false))}
          onDelete={(notify) => void remove(notify)}
          deleting={deleting}
          onKeep={() => setDeleting(false)}
          noteAsk={noteAsk}
          onReply={(answer) => void reply(answer)}
          onNote={(shared) => void note(shared)}
          onBlock={(account) => void act("calendar.block", { key: panel.key, account }).then((made) => made && onNotice("Blocked as Busy on the other calendar."))}
          onClose={() => select(null)}
          over={!beside}
        />
      ) : (
        (wide || dayOpen) && idle
      )}
    </div>
  );
}
