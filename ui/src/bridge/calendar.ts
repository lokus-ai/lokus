/** @part-of ui.bridge */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getWindowRoot, toCoreError } from "./core";

export interface CalAccount {
  id: string;
  provider: "google" | "microsoft";
  email: string;
  name: string;
  signed_in: boolean;
}

export interface CalCalendar {
  account: string;
  id: string;
  name: string;
  color: string;
  hidden: boolean;
  primary: boolean;
  default: boolean;
}

export interface CalGuest {
  email: string;
  name: string;
  optional: boolean;
  /** accepted, declined, tentative or needsAction */
  reply: string;
}

/** A stretch of an event's notes with its marks; `href` is a web or mail address that is safe to open. */
export interface CalRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
}

/** One block of an event's notes, as Rust read them out of the provider's HTML or markdown. */
export interface CalBlock {
  kind: "paragraph" | "heading" | "quote" | "bullet" | "number" | "pre";
  depth?: number;
  number?: number;
  runs: CalRun[];
}

export interface CalEvent {
  key: string;
  account: string;
  calendar: string;
  id: string;
  /** The invitation's own id: the same on every account it reaches. */
  uid: string;
  title: string;
  /** Both ends as UTC, like 2026-12-01T15:00:00Z. */
  start: string;
  end: string;
  all_day: boolean;
  zone: string;
  location: string;
  description: string;
  guests: CalGuest[];
  organizer: string;
  /** This person organises it, so may change it. */
  mine: boolean;
  /** As a guest, this person may invite more people. */
  guests_can_invite: boolean;
  reply: string;
  meeting: { kind: "meet" | "teams"; url: string } | null;
  want_meeting: boolean;
  repeat: string | null;
  series: string | null;
  link: string;
  /** Changed here and not sent to the guests yet. */
  pending: boolean;
  /** An invitation that has never been sent. */
  unsent: boolean;
  changes: string[];
  /** Guests typed here and not sent yet. */
  added: string[];
  /** On its way to the provider (offline, or not sent this minute yet). */
  queued: boolean;
  error: string | null;
  note: string | null;
}

export interface CalStatus {
  accounts: CalAccount[];
  calendars: CalCalendar[];
  waiting: { n: number; key: string; op: string; error: string | null }[];
  synced: string | null;
  available: { google: boolean; microsoft: boolean; stand_in: boolean };
  /** The Mac's 12 or 24 hour choice, when it is set there (added by the desktop app). */
  hours24?: boolean | null;
}

export interface CalMember {
  member: string;
  name: string;
  emails: string[];
  updated: string;
  age_minutes: number | null;
  busy: [string, string][];
}

export interface CalBusy {
  email: string;
  known: boolean;
  times: [string, string][];
}

export interface CalSlot {
  start: string;
  end: string;
  local: string;
}

/** Run a calendar command (`calendar.events`, `calendar.event.update`, …): JSON in, JSON out. */
export async function runCalendar<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>("calendar_run", { name, args: args ?? null, root: getWindowRoot() });
  } catch (raw) {
    throw toCoreError(raw);
  }
}

/** Send what is waiting and read what changed, now instead of at the next minute. */
export function syncCalendar(): void {
  void invoke("calendar_sync").catch(() => undefined);
}

/** Told after every round with the providers and after a change made in any window; `changed` when the local copy moved, `offline` only after a round. */
export function onCalendarSynced(handler: (changed: boolean, offline?: boolean) => void): () => void {
  const stop = listen<{ changed: boolean; sync?: { offline: boolean } }>("calendar:synced", ({ payload }) =>
    handler(payload.changed, payload.sync?.offline),
  );
  return () => void stop.then((off) => off());
}
