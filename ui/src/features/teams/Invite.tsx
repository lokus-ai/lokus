/** @part-of ui.teams */
import { type FormEvent, useEffect, useState } from "react";

import { track } from "../../bridge/analytics";
import type { Own } from "../../bridge/core";
import { relay } from "../../bridge/sync";
import { Icon } from "../../shell/Icon";
import { useStore } from "../../shell/store";
import { app, notify } from "../../shell/workspace";
import { useMe } from "../profile/profiles";
import {
  asWhat,
  invited,
  join,
  joinLink,
  type Made,
  filesInWords,
  notNow,
  single,
  ownHere,
  type Role,
  sharedAlready,
  type Waiting,
  whoSent,
} from "./invites";

/** An invite nobody has used yet, as its owner sees it. */
export interface Invite {
  code: string;
  role: Role;
  expires_at: number;
  email: string | null;
  sent_at: number | null;
}

/** What went wrong, without the plumbing's own preface. */
const said = (e: unknown) =>
  (e instanceof Error ? e.message : String(e))
    .replace(/^the relay refused: /, "")
    .replace(/^./, (c) => c.toUpperCase());
const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** "6 days", "3 hours": how long from now, or how long ago. */
function span(seconds: number): string {
  const s = Math.abs(seconds);
  if (s >= 36 * 3600) return `${Math.round(s / 86400)} days`;
  if (s >= 5400) return `${Math.round(s / 3600)} hours`;
  if (s >= 90) return `${Math.round(s / 60)} minutes`;
  return "a minute";
}

/**
 * The pop-up an owner invites people from: addresses collected as chips, what they may do, and
 * one Send. An invite can also go out as a link, for someone the owner would sooner message.
 */
export function InviteDialog({
  server,
  token,
  base,
  workspace,
  onClose,
  reload,
}: {
  server: string;
  token: string;
  base: string;
  workspace: string;
  onClose(): void;
  reload(): Promise<void>;
}) {
  const me = useMe();
  const [people, setPeople] = useState<string[]>([]);
  const [typing, setTyping] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  /** Turn what is typed (or pasted, several at once) into chips. */
  const keep = (text: string) => {
    const more = text
      .split(/[\s,;]+/)
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    if (more.length) setPeople((had) => [...new Set([...had, ...more])]);
    setTyping("");
  };
  const all = [
    ...new Set([
      ...people,
      ...typing
        .split(/[\s,;]+/)
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean),
    ]),
  ];
  const bad = all.filter((p) => !ADDRESS.test(p));

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!all.length || bad.length) return;
    setBusy(true);
    setProblem("");
    const left: string[] = [];
    const problems: string[] = [];
    let sent = 0;
    for (const email of all) {
      try {
        const made = await relay<Made>(
          server,
          token,
          "POST",
          `${base}/invites`,
          { role, email, name: me?.name ?? "" },
        );
        if (made.sent) sent += 1;
        else
          problems.push(
            `The email to ${email} could not be sent. They are under Invited: copy their link and send it yourself.`,
          );
      } catch (err) {
        left.push(email);
        problems.push(said(err));
      }
    }
    track("action", {
      feature: "team",
      action: "invite_sent",
      count: sent,
      role,
    });
    if (sent)
      notify(
        sent === 1
          ? `Invitation sent to ${all.find((p) => !left.includes(p)) ?? all[0]}`
          : `${sent} invitations sent`,
      );
    setBusy(false);
    await reload();
    if (!problems.length) return onClose();
    setPeople(left);
    setTyping("");
    setProblem([...new Set(problems)].join(" "));
  };

  const link = async () => {
    setProblem("");
    try {
      const made = await relay<Made>(server, token, "POST", `${base}/invites`, {
        role,
      });
      await navigator.clipboard.writeText(joinLink(server, made.code));
      notify("Invite link copied. It works once, for 7 days.");
      await reload();
      onClose();
    } catch (err) {
      setProblem(said(err));
    }
  };

  return (
    <div className="overlay invite-overlay" onMouseDown={onClose}>
      <div
        className="invite-dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
      >
        <form onSubmit={send}>
          <header>
            <h2>Invite people to {workspace}</h2>
            <button
              type="button"
              className="invite-close"
              aria-label="Close"
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </header>
          <label htmlFor="invite-to">To</label>
          <div
            className="invite-to"
            onClick={(e) =>
              (
                e.currentTarget.querySelector(
                  "input",
                ) as HTMLInputElement | null
              )?.focus()
            }
          >
            {people.map((p) => (
              <span
                key={p}
                className={`invite-chip${ADDRESS.test(p) ? "" : " bad"}`}
              >
                {p}
                <button
                  type="button"
                  aria-label={`Remove ${p}`}
                  onClick={() => setPeople((had) => had.filter((x) => x !== p))}
                >
                  <Icon name="close" size={10} />
                </button>
              </span>
            ))}
            <input
              id="invite-to"
              autoFocus
              type="text"
              inputMode="email"
              autoComplete="off"
              spellCheck={false}
              value={typing}
              placeholder={
                people.length ? "" : "name@company.com, another@company.com"
              }
              onChange={(e) =>
                /[\s,;]/.test(e.target.value)
                  ? keep(e.target.value)
                  : setTyping(e.target.value)
              }
              onBlur={() => typing.trim() && keep(typing)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && typing.trim()) {
                  e.preventDefault();
                  keep(typing);
                }
                if (e.key === "Backspace" && !typing)
                  setPeople((had) => had.slice(0, -1));
              }}
            />
          </div>
          <label id="invite-as">Invite as</label>
          <div className="segmented invite-as" role="radiogroup" aria-labelledby="invite-as">
            <button type="button" role="radio" aria-checked={role === "editor"} className={role === "editor" ? "active" : ""} onClick={() => setRole("editor")}>
              Editor
            </button>
            <button type="button" role="radio" aria-checked={role === "viewer"} className={role === "viewer" ? "active" : ""} onClick={() => setRole("viewer")}>
              Viewer
            </button>
          </div>
          <p className="invite-note">
            They get an email from Lokus and join in one click, able to {role === "editor" ? "read and change everything" : "read everything, not change it"}.
          </p>
          {(problem || bad.length > 0) && (
            <p className="invite-problem">
              {problem ||
                `${bad.map((b) => `“${b}”`).join(", ")} ${bad.length === 1 ? "is not an email address" : "are not email addresses"}.`}
            </p>
          )}
          <footer>
            <button
              type="button"
              className="invite-link"
              onClick={() => void link()}
            >
              <Icon name="share" size={14} /> Copy invite link
            </button>
            <button
              className="primary"
              disabled={busy || !all.length || bad.length > 0}
            >
              {busy ? "Sending…" : "Send"}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

/** The people who have been invited and have not answered, as rows in the list of people. */
export function PendingRows({
  server,
  token,
  base,
  invites,
  reload,
}: {
  server: string;
  token: string;
  base: string;
  invites: Invite[];
  reload(): Promise<void>;
}) {
  const now = Date.now() / 1000;
  const copy = (code: string) =>
    void navigator.clipboard
      .writeText(joinLink(server, code))
      .then(() => notify("Invite link copied"));
  const again = async (i: Invite) => {
    try {
      const made = await relay<Made>(
        server,
        token,
        "POST",
        `${base}/invites/${i.code}/send`,
      );
      notify(
        made.sent
          ? `Sent again to ${i.email}`
          : `The email to ${i.email} could not be sent. Copy the link and send it yourself.`,
      );
    } catch (err) {
      notify(said(err));
    }
    await reload();
  };
  const cancel = async (i: Invite) => {
    await relay(server, token, "DELETE", `${base}/invites/${i.code}`).catch(
      (err) => notify(said(err)),
    );
    await reload();
  };
  if (!invites.length)
    return <p className="team-empty">Nobody is waiting on an invitation.</p>;
  return (
    <div className="settings-list team-list">
      {invites.map((i) => (
        <div key={i.code} className="settings-item">
          <span className="team-avatar waiting">
            {i.email ? (
              i.email.slice(0, 1).toUpperCase()
            ) : (
              <Icon name="share" size={13} />
            )}
          </span>
          <div className="settings-item-main">
            <strong>{i.email ?? "Invite link"}</strong>
            <small>
              {i.email
                ? i.sent_at
                  ? `Invited ${span(now - i.sent_at)} ago`
                  : "The email could not be sent"
                : "Not used yet"}{" "}
              as {i.role === "editor" ? "an editor" : "a viewer"}
            </small>
          </div>
          <span className="team-pill pending">Pending</span>
          {i.email && (
            <button
              className="settings-button"
              disabled={Boolean(i.sent_at && now - i.sent_at < 60)}
              onClick={() => void again(i)}
            >
              Resend
            </button>
          )}
          <button className="settings-button" onClick={() => copy(i.code)}>
            Copy link
          </button>
          <button className="link danger" onClick={() => void cancel(i)}>
            Revoke
          </button>
        </div>
      ))}
    </div>
  );
}

/** One invitation, with the question of where its workspace should live when that needs asking. */
function Invitation({ w, onLater }: { w: Waiting; onLater?(): void }) {
  const vault = useStore(app, (s) => s.vault);
  const joining = useStore(invited, (s) => s.joining);
  // The folder open now, and whether joining in it would give anything away.
  // A folder whose team this account is not in is still that team's: another is not joined in it,
  // and an invitation to that very team is joined right here, with nothing asked.
  const sync = useStore(app, (s) => s.sync);
  const tree = useStore(app, (s) => s.tree);
  const outside = sync.status === "outsider";
  const home = outside && sync.workspace === w.workspace;
  const taken = sharedAlready() || (outside && !home);
  // Counted in Rust, again when the folder or what is in it changes. Until it has answered, the folder is not joined in.
  const [own, setOwn] = useState<(Own & { root: string }) | null>(null);
  const root = vault?.root ?? "";
  useEffect(() => {
    let gone = false;
    void ownHere().then((found) => !gone && setOwn({ ...found, root }));
    return () => void (gone = true);
  }, [root, tree]);
  const mine = own?.root === root ? own : null;
  const ask = Boolean(vault) && !taken && !home && mine !== null && mine.count > 0;
  // Files of the person's own are shared only by their pressing "In this folder" while that folder is open.
  const [picked, setPicked] = useState<string | null>(null);
  const where = home || (ask ? picked === vault?.root : !taken && mine?.count === 0) ? "here" : "new";
  const [problem, setProblem] = useState("");

  const go = () => {
    setProblem("");
    // The open folder was picked on what the card said it holds: joined only if it still holds that.
    void join(w, where, home || (ask && where === "here" && mine ? mine : false))
      .then((now) => {
        if (!now) return;
        setOwn({ ...now, root });
        setProblem(now.count ? `What “${vault?.name}” holds changed since this was shown: ${filesInWords(now)} now. Nothing was joined: look again, then press Join.` : `“${vault?.name}” holds nothing of yours now. Nothing was joined: press Join again.`);
      })
      .catch((e) => setProblem(said(e)));
  };

  return (
    <div className="invited">
      <div className="invited-head">
        <span className="invited-tile">
          {(w.name.match(/[\p{L}\p{N}]/u)?.[0] ?? "L").toUpperCase()}
        </span>
        <div>
          <strong>
            {whoSent(w)} invited you to {w.name}
          </strong>
          <small>
            You would join as {asWhat(w.role)}
            {w.from && w.from_name ? `. From ${w.from}.` : "."}
          </small>
        </div>
      </div>
      {ask && (
        <div
          className="invited-where"
          role="radiogroup"
          aria-label={`Where ${w.name} should live on this computer`}
        >
          <button
            role="radio"
            aria-checked={where === "new"}
            className={where === "new" ? "on" : ""}
            onClick={() => setPicked(null)}
          >
            <b>In its own folder</b>
            <small>
              A new folder in Documents. Your files in “{vault?.name}” stay yours.
            </small>
          </button>
          <button
            role="radio"
            aria-checked={where === "here"}
            className={where === "here" ? "on" : ""}
            onClick={() => setPicked(vault?.root ?? null)}
          >
            <b>In “{vault?.name}”</b>
            <small>
              {mine && filesInWords(mine).replace(/^./, (c) => c.toUpperCase())} already here{" "}
              {mine && single(mine) ? "becomes" : "become"} the team’s too: notes, code, pictures, everything in it.
            </small>
          </button>
        </div>
      )}
      {taken && (
        <p className="invited-note">
          This folder is already shared with another workspace, so {w.name} gets
          its own folder in Documents.
        </p>
      )}
      {problem && <p className="invited-note error">{problem}</p>}
      <div className="update-actions">
        <button className="primary" disabled={joining === w.code} onClick={go}>
          {joining === w.code ? "Joining…" : `Join ${w.name}`}
        </button>
        {onLater && (
          <button className="link" onClick={onLater}>
            Not now
          </button>
        )}
      </div>
    </div>
  );
}

/** The pop-up for someone who has been invited: who by, to what, and one button. */
export function Invited() {
  const waiting = useStore(invited, (s) => s.waiting);
  const later = useStore(invited, (s) => s.later);
  const next = waiting.find((w) => !later.includes(w.code));
  if (!next) return null;
  return (
    <aside
      className="update-card invited-card"
      role="status"
      aria-live="polite"
    >
      <Invitation key={next.code} w={next} onLater={() => notNow(next.code)} />
    </aside>
  );
}

/** Every invitation waiting, for Settings: the ones put away with "Not now" are still here. */
export function InvitedList() {
  const waiting = useStore(invited, (s) => s.waiting);
  if (!waiting.length) return null;
  return (
    <>
      <h3>
        {waiting.length === 1
          ? "You have an invitation"
          : "You have invitations"}
      </h3>
      <div className="settings-list invited-list">
        {waiting.map((w) => (
          <Invitation key={w.code} w={w} />
        ))}
      </div>
    </>
  );
}
