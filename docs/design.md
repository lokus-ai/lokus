# Lokus design

One living document. It describes the system as it is designed today and is edited in place;
there are no amendments. Why a choice was made, and who made it, is in
[`decisions.md`](./decisions.md).

Status words used below: **built** (in this branch and runnable), **building** (the current
slice), **planned** (designed, no code).

## 1. Goal

A notes app for teams that feels like Notion and Obsidian together: plain markdown files on your
disk, a fast live-preview editor, and real-time collaboration. Local-first: every device has a
full copy and works offline; the server is where devices meet. Light and quick, without giving
up features or UX to get there.

This is a ground-up rewrite. The previous app is kept at tag `v1-legacy` for reference only;
none of its code is carried over.

## 2. Stack

| Layer | Choice | Why |
|---|---|---|
| Shell | Tauri 2 | One Rust codebase for macOS, Windows, Linux, iOS and Android; uses the system webview |
| Logic | Pure-Rust `lokus-core` | Files, index, search, links and sync live here; no Tauri and no networking inside it |
| UI | React + TypeScript | A view layer only: it renders and sends commands |
| Editor | CodeMirror 6 | The markdown text is the document, so saving cannot corrupt a file; gives live preview |
| Collaboration | Yjs in the editor, `yrs` in Rust | Same format on both sides; offline merge and live cursors |
| Server | Supabase (auth, Postgres, storage) + one Rust websocket relay | Supabase alone cannot relay durable edits |
| Analytics | PostHog | Product events and how sync is doing, with an opt-out; note content is never sent |

## 3. Repo layout

```text
crates/
  lokus-core/     vault, commands, watcher; later index, search, links   (building)
  lokus-cli/      the `lokus` binary: run core commands on a real vault  (building)
  lokus-calendar/ calendar: Google and Microsoft 365 client, local copy   (built, stand-in only)
  lokus-sync/     CRDT documents, local update store, sync client         (planned)
  lokus-server/   websocket relay, roles, persistence                     (planned)
apps/
  desktop/        Tauri shell: thin, forwards commands                    (building)
  mobile/         the same shell on mobile targets                        (planned)
ui/src/
  bridge/         the only code that calls Rust, the network, Supabase or PostHog
  shell/          layout, tabs, command palette, quick switcher, tokens
  editor/         CodeMirror extensions
  features/       one folder per feature (file-tree, page-header, auth, analytics, ...)
checks/           the scripts that enforce the hard rules
docs/             this file and the decision log
parts.json        which part owns which folder; MAP.md is generated from it
```

## 4. Data pipeline

1. A keystroke becomes a CRDT update in the editor.
2. The core stores the update in local SQLite and writes the plain `.md` file shortly after.
3. The core updates the search index and the link and backlink index.
4. The sync client sends the update over a websocket; the relay stores it and fans it out.
5. Other devices apply it and rewrite their `.md` file.

Today (**building**): steps 1 to 2 without the CRDT. The editor holds the text, the core writes
it atomically (temp file, then rename), and a watcher reports outside changes. Steps 3 to 5 are
**planned**.

The vault is plain markdown. Page cover, icon and properties live in YAML frontmatter, so a note
is still a normal file in any other editor. App state lives in `.lokus/` inside the vault.

## 5. Commands, and how we test

Every feature is a named command with JSON in and JSON out: `note.create`, `vault.tree`,
`editor.toggleBold`, `team.invite`. The same commands power the command palette, keyboard
shortcuts, plugins and AI tools.

- **Core commands** are registered in `lokus-core`. The Tauri shell exposes a single `run`
  entry that forwards to that registry.
- **UI commands** (editor and shell actions) are registered in the UI.
- **Desktop menus** present those same registered commands, not separate implementations.
  On macOS, Lokus → Settings… uses Command-comma, after About and before Services. On Windows
  and Linux, Settings is in Edit, Quit in File, and About in Help; Mac-only app items are absent.
  File offers New Note, Today's Note, New Note from Template, New Window, Open Vault, Save,
  Close Tab and Close Window. Edit keeps system clipboard actions and adds search
  across notes. Format offers the existing marks, link, headings and normal text. View offers
  the command palette, note/heading navigation, sidebar, assistant and graph; Window adds next
  and previous tab to the supported system window controls. Predefined Undo/Redo and Fullscreen
  appear only on macOS; Minimize/Maximize appear on macOS and Windows, not Linux, following
  [Tauri's platform support](https://docs.rs/tauri/latest/tauri/menu/struct.PredefinedMenuItem.html).
  Ordinary editing shortcuts still belong to the focused editor or input on every platform.
  Unbuilt actions (such as print/export) and a
  new folder prompt are not advertised; folder creation remains in the file tree.
  Commands are sent only to the focused window. Unavailable items stay visible but disabled:
  workspace commands need a vault and no dialog, note commands need a visible note, tab
  navigation needs multiple tabs, and Format needs focus in the visible note's text editor
  (not another input or frame). The bridge checks again before running a command. Native menu
  accelerators own their shortcuts, so the UI and CodeMirror do not execute them a second time.
  macOS Control-Tab/Control-Shift-Tab run through the same UI command route while cancelling the
  native default, because WebKit otherwise consumes them for focus navigation.
  Settings opens even without a vault, focuses its controls, keeps Tab within the dialog and
  makes the workspace behind it inert. Dismissal restores the previous focus; follow-on
  news/sign-in dialogs replace Settings and keep their own focus, including before a vault.
  When opened over a still-valid command menu, Settings first dismisses it and restores its
  captured target, so that target becomes the return focus. Invalidated targets are not restored.
  Editor commands reject a note hidden by Graph, a file
  viewer or Settings. Native menu actions send a command ID, not a captured note path;
  formatting targets the currently focused visible note at execution. Context callers can
  supply an optional captured `path` to mark, heading and link commands; a mismatch with the
  current note is rejected instead of editing that different note.
  Menus never substitute note formatting for system clipboard operations.
  Placement follows [Apple's menu-bar guidance](https://developer.apple.com/design/human-interface-guidelines/the-menu-bar)
  ([readable HIG text](https://appstoreguidelines.com/human-interface-guidelines/version/17/the-menu-bar/))
  and [Tauri's native-menu platform behavior](https://v2.tauri.app/learn/window-menu/).
- **`lokus` CLI** runs any core command against a real vault:
  `lokus note.read --vault ~/notes '{"path":"Welcome.md"}'`.
- **Dev channel** (debug builds only): a unix socket in the running app that runs any command,
  core or UI, and returns the real result.

Testing is running real commands on real files and checking the real result, plus a small set of
scripted flows. We do not write piles of generated unit tests. The one always-on check is
fidelity: `vault.fidelity` reads and rewrites every note in a deliberately nasty fixture vault
and fails unless every file is byte-identical.

## 5b. Everyday features (built)

Small things that make it a daily driver, all plain commands over plain files:

- **Right-click menus:** every surface that shows a thing has one menu, drawn by the shared
  `ui/src/shell/contextMenu.ts` (`openMenu`), and every item in it is a registered command sent
  the captured thing and the folder that was open, never the current selection. A note or file
  has the same menu wherever it is shown (`fileMenu`): Open (Close tab, Close others and Close
  to the right on a tab), Open in new tab, Reveal in sidebar, Rename, Move to…, Duplicate
  (notes), Copy link (notes), Show in Finder, Ask the assistant about this (files that are not
  notes), Move to trash. A picture in a note offers Edit picture link and Copy picture address. That
  covers sidebar files, tabs, the file viewer, linked mentions and the assistant's file cards (a
  file still on an unsent message offers Remove from message in place of Rename and the
  trash). A sidebar
  folder and the sidebar's empty space offer New note and New folder there; a folder adds Rename
  and Move to trash. A link in a note offers Open link, Open in new tab and Copy link; a
  customer row Open, Archive or Bring back, and Delete… (which still asks); a chat message Copy
  and, for an answer, Insert into note; tables and task cards keep the menus described with them.
  Right-click, the Menu key or Shift+F10 opens it (in a note, for the link the caret is in);
  arrows, Home, End, Enter and Space work it; Escape or Tab closes it and puts focus back. The
  thing stays outlined while its menu is open. The menu closes, and its command is not run, when
  the thing leaves the screen, another folder opens or Settings opens; each command checks the
  folder again itself, and Rename typed for one folder's file is refused once another folder is
  open. Rename from any surface is the sidebar's inline rename (`tree.rename`), so a name is
  only ever changed inside the open folder. Text being written (the note's own text, text boxes,
  selected text) keeps the system's menu, for spelling and the clipboard.
- **Folders in the sidebar:** opening a file shows its parents unless the person has closed
  them. A manually closed folder stays closed through edits, tab changes and renaming it
  in the sidebar; its nested folder choices follow the rename too. The separate
  **Collapse all folders** sidebar button and `tree.collapseAll` command close every folder
  in the open workspace, including nested folders, without closing files, changing text or
  stopping sync. `tree.revealActive` (**Reveal active file in sidebar**) reopens the active
  file's parents and brings its row into view. Folder choices belong to the current workspace
  and window; switching workspaces starts a fresh tree, not another workspace's choices.
- **Moving a note or folder:** dragging its sidebar row onto a folder (or onto the empty space,
  for the top of the workspace) and **Move to…** in its menu (a list of the folders, filtered as
  you type) are the same command, `note.move` `{path, to}`. It is a rename to the new place, so
  links to the note keep working exactly as they do after a rename; a name already taken there
  is refused. The box for choosing a folder closes when another workspace opens. A move never
  writes into a note. The notice of a move offers Undo (`note.undoMove`), and Cmd+Z does the same
  when the keyboard is not in a note or a box; it undoes the move made last, until another file is
  moved or renamed or another workspace opens (the notice goes with it, and Cmd+Z is then the
  system's own again). Undo is refused, in words, when something else now has the old place; it
  never overwrites. It moves only the note that was moved, and the core alone says
  which that is (`Vault::still`, one place): a file or folder's mark (`note.mark`) is the time
  it was made, `note.rename` and the synced rename take `only` and move nothing when the mark
  at `from` is another. Every write Lokus makes replaces the file but carries that time over
  (`write_atomic`), whichever part asked for it: a save, a database cell, a restored version,
  an edit from another device. So the note typed into since the move still goes back; a note
  trashed and made again under the name, or a file put there by another program, is refused in
  words. Undo is offered only when it can work: the move itself gives back the mark
  (`note.rename` returns `mark`), and gives none where a file's made-time cannot be read or is
  kept only to the second or the hundredth (FAT, exFAT, some shares); the notice then says
  "Moved to X" with no Undo and Cmd+Z does nothing. Carrying the time is one more system call on
  the new file before it takes the name, never a reason for a save to fail: where the system
  cannot set it (Linux) or refuses, the save goes on as before, and a note written since the
  move is then refused by Undo, in words. The label carried while dragging is drawn on the page,
  not inside the sidebar. A move to a place Lokus will not write to is refused in plain words.
- **Tabs:** a tab is never narrower than its name can be read in (136 px); more tabs than fit
  scroll sideways and the open one is kept in view. The full name is the tab's tooltip. A tab is
  dragged to a new place. The strip is one stop for the Tab key (arrow keys move inside it).
  Cmd+T opens Go to note for a new tab; `tab.reopen` brings back the tab closed last (it has no
  key: Cmd+Shift+T is Tasks); Cmd+[ and Cmd+] go back and forward through the notes shown in
  this window. A reopened tab goes back before the tab that stood after it, when that one is
  still open. An end of the strip with tabs off it fades out. None of this is kept after the
  window closes, or when another workspace opens.
- **Find in a note:** Cmd+F opens a bar over the note (CodeMirror's own search, with our bar):
  the count ("3 of 12", "No matches"), next and previous (Enter, Shift+Enter, Cmd+G and Cmd+Shift+G, which open the graph only
  while the bar is not open; while it is open they are next and previous wherever the keyboard
  is), Escape closes it. The bar floats over the note's top right corner and keeps one width, so
  the note does not move when it opens. It never changes the note. `ui/src/editor/find.ts`.
- **Go to note, the command list and search:** a box opened by a shortcut takes every key from
  the shortcut on, and Return only opens what is chosen; nothing typed reaches a note. Go to
  note matches folder names too. A query matching nothing says so and chooses nothing. Search
  shows how many notes it found, scrolls, and names a note as the sidebar does. The command
  list has Theme: light, dark and match the system (the Appearance setting, no new one). "New
  note from a template" with no template yet offers to create one: a note in `Templates`,
  named by what was typed (leading dots left off). A folder the user spelled `templates` is that
  same folder: it is used as it is, never renamed, and no second one is made.
- **Pictures in a note:** `![words](path)` is looked for beside the note, then from the top of
  the workspace; `../` is followed, and a path that would leave the workspace is never loaded.
  A note moved to another folder keeps its text, so its `../assets/x.png` may no longer lead
  to the picture: when the path as written finds nothing, the picture is the one file of the
  workspace whose path ends with it less the leading `../`. When no file or more than one could
  be meant, nothing is guessed: a box reads "Picture not found: <path as written>". A path
  without `../` that names a file from the top of the workspace is that file. The lookup starts
  from the note being drawn (each note's view carries its own path), never from the note that
  was in front before it. The note's file still says the old path, so another program reading
  the folder may not find the picture. A click on a picture leaves it drawn; a double click, or
  the arrow keys, put the caret in it and show its markdown above the picture (its menu's "Copy
  picture address" gives the path as the note has it either way), which stays
  drawn, so the text below moves by a line at most. A first heading is not drawn a second time
  under the title only while it equals the note's name, judged again the moment the note is
  renamed (it is still in the file, and shown when the caret is moved into it; arrow up from the
  line below reaches it, under properties too). A wide table shows a soft edge on a side where
  more of it lies; a title too long for the column ends in an ellipsis.
- **Links inside a note:** `[[Note#Heading]]` and `[[Note^block]]` open the note at that place;
  `![[Note#Heading]]` embeds just that part. "Go to a heading" lists the open note's headings.
  A link to a web page, `[words](https://…)`, opens in the browser on a click, as a link to a
  note opens the note (Option-click or the arrow keys to change it). Only `https` addresses.
  A picture, `![words](file)`, is shown when its file name has brackets in it too.
  A link whose address is on the line below, or a picture written over two lines, stays as text.
  A note that cannot be drawn does not open, and the note on screen stays as it was.
- **Tables:** a table in a note is edited as a table. A table wider than the note's column
  scrolls sideways by itself; the text around it keeps wrapping to the column, and a cell never
  breaks inside a word. A click in a cell types into that cell (the
  cell shows its own markdown while typed in, the rest stay drawn), Tab and Enter move on and make
  a new row past the last one, and a right-click adds or removes a row or a column. Shift+F10 or
  the Menu key opens the same command menu from a cell. Arrow keys, Home and End move through
  its actions; Enter or Space chooses one. The target cell stays outlined while its menu is
  open. Escape or Tab dismisses it and restores the cell's
  selection. The menu stays inside the window and closes on outside focus/click, window blur,
  scrolling, resize, or a change to the captured note, document, selection or editable state.
  It never applies an old action to a replacement row or hidden note. Header deletion and
  deletion of the last column are not offered. The existing table actions use named commands
  and the shared `ui/src/shell/contextMenu.ts` presentation; ordinary inputs and source text
  retain native menus. No clipboard bridge or native popup is added. A link in a
  cell, to a note or to a web page, reads as its words and opens on a click. Each
  keystroke changes only that cell's text in the file, so the note is still a plain markdown
  table. When the file changes outside the app, only the part that differs is replaced in the
  open note, so the cell being typed in keeps the keyboard. If the row being typed in is itself
  removed outside, the next key goes nowhere instead of into the row that took its place. `ui/src/editor/livePreview.ts`.
  Tried in the real app on a Mac.
- **Daily note:** `Daily/YYYY-MM-DD.md`, created on first use from `Templates/Daily.md` if present.
- **Templates:** any note in `Templates/`; `{{date}}`, `{{time}}` and `{{title}}` are filled in.
- **Trash:** deleting moves a file to `.lokus/trash/`; "Restore from the trash" puts it back.
  A note a teammate deletes while it is open here closes its tab and says so, so nobody goes on
  typing into a note that is gone; it is in this computer's trash too. The graph or a file in
  front stays in front, and while it is in front keys do not reach the note underneath, however
  it was brought forward; the note takes the keyboard again when it is back in front. A note that is not shared, with words not yet in its file, keeps its tab,
  and saving brings it back. Known limit: in a shared note, keys typed in the instant between the
  delete arriving and the tab closing (about a tenth of a second) reach no file.
- **Version history:** when a note is overwritten (by you, a teammate's edit or the assistant) its
  old text is kept in `.lokus/history/`, at most one copy every five minutes and fifty per note.
  "Version history" restores one; what it replaces is kept too. History is per device and does
  not follow a rename.
- **Settings:** a dialog with pages for appearance (theme), the editor (typeface, text size, line
  spacing, page width), the assistant, plugins and privacy. The assistant's model is chosen in the
  chat box.

## 5c. Customers (page, list, people and the push door built; no connectors yet)

For a small team that cannot see, across Slack, Linear, messages and its own admin page, which
customer needs someone and what that customer's story is.

| Thing | What it is on disk |
|---|---|
| A customer | A note with `type: customer`, by default in `customers/`. Every other property is a fact about them; none is a fixed field |
| Something that happened | A note in the folder named after the customer (`customers/Acme/`), with `kind` (issue, message, event), `source` (slack, linear, admin), `at`, `status`, `from` and `title` |
| The summary | The customer note's `summary` property |
| The list | A note with `view: customers` and `source: <folder>` |

- **The customer's page** is a note like any other: the same title, icon and cover, in the same
  column. Under the title come the details as a list of properties (health first, with the
  reason in words), then where things stand, open issues, activity by day, and the note's own
  text under "Notes". All of it is edited in place.
- **The list** is one table split into "Needs attention" and "Doing fine", ordered by health,
  then open issues, then silence. A "What is going on" column gives the reason in words (open
  issues, any date detail coming up within 45 days, silence of 14 days). After the fixed
  columns come the team's own: "Add column" at the end of the header picks an existing detail or
  makes a new one with a type; a column's header menu sorts, sets its type, moves it and
  removes it; a cell in a team column is edited in place.
- **Conversations.** A message carries `thread`, `channel` and `direction` (`in` from the
  customer, `out` from us). Messages with the same thread are one conversation: a single line
  that opens into who said what, in order. When the customer spoke last it is marked "Waiting
  on us", and that becomes a reason in the list ("Waiting on our reply for 2d").
  What was said is drawn the way a note is (bold, lists, links). A message from Slack keeps the
  text Slack sent in its note, and is shown the way Slack shows it: `<@U1|Pavan>` reads "@Pavan",
  `<https://x|the doc>` is a link that opens in the browser, `*this*` is bold. An address
  that is not `https` cannot be opened, so it is written out next to its words.
- The list has a "Waiting on us" view: every conversation, across customers, where the customer
  spoke last, the longest wait first. It cannot yet tell a question from a thank-you.
- Clicking an issue or event opens the rest of it underneath, in place; "Open as a note" is
  there for when the note itself is wanted.
- **Pictures.** A page's `icon` may be a picture (a file in the vault or a web address) as well as
  an emoji. A customer's is its logo and a person's is their face; it shows on the page, its tab,
  the list and the people rows. Without one, the first letter is shown.
- An issue is open unless its `status` is done, closed, resolved, fixed or cancelled.

**Details have types, and the team chooses them.** A detail is text, a number, money, a date, a
person, a label or a link. The type decides how it is shown and sorted (money gets its sign and a
total under its column; a date reads "Dec 15, 2026, in 32d"). Nothing reads the type from the
detail's name. The choices live in the list's own note, so the whole team shares them:

| Property on the list note | Holds |
|---|---|
| `fields: [seats number, renewal date]` | the type of each detail the team has set |
| `hidden: [signed_up]` | details kept off the customer's page |
| `columns: [plan, owner, mrr]` | the list's columns, in order |

A detail the team has not typed starts from a short built-in list (plan, owner, mrr, domain,
renewal) and otherwise from what its value looks like. Each detail's menu sets its type, hides
it, and shows its history.

**History of a detail.** When a detail changes, whatever changed it also adds an event note with
`field: <name>` ("Plan changed from Growth to Scale"). The detail's menu lists those. Editing a
detail by hand in the app does not record history yet.

**People.** Someone at a customer is a note with `type: person` and `customer: <name>`, by
default in `people/`. A person is the same person whichever tool names them: an item's `from`
is theirs when it matches the note's name, `email`, `slack` or anything in `also`. The
customer's page lists its people (who is waiting on us, who has open requests); a person's page
shows what they asked for and every conversation they took part in.

**Getting data in: the push door (built; live only on a relay running this build).** A team's
own systems send facts; Lokus does not ask each team to build an API.

```
their backend --POST /v1/ingest (key)--> relay inbox --one device takes it--> notes --sync--> everyone
```

- An owner makes a key in Settings, Team. The key is shown once; the relay keeps only its hash.
  A workspace has at most 20; removing one stops it at once; making and removing are recorded.
- A fact names a customer (its domain, the team's own id, or its name) and carries any of:
  `set` (details; each key becomes a property), `event` (one thing that happened: an issue, a
  message, a payment), and `person`. Up to 100 facts a request, 32 KB each.
- The relay checks only the envelope. It never reads or writes a note, so it keeps each fact in
  an `inbox` table until one signed-in device that may edit takes it, writes it, and says so.
  A fact is handed to one device at a time; one that was taken and not finished is handed out
  again after two minutes. At most 10,000 may wait.
- The writing is `lokus_core::ingest::apply`: it finds or makes the customer's note, sets the
  details, writes a history event for each detail that changed, and upserts the event and the
  person. The same fact twice changes nothing, so a sender may retry. A name is only ever a
  file name, never a path; a detail may not be `type`, `view`, `source` or `summary`; text is
  kept to one line so it cannot start a second properties block. A fact that makes no sense is
  reported and dropped, not retried.
- Settings also gives the owner a request to paste into a terminal and a brief to hand a coding
  assistant, which is how "the assistant sets it up" works today.

Checked by tests in `crates/lokus-core/src/ingest.rs`, one in `crates/lokus-server/tests/relay.rs`,
and the flow `checks/flows/push-facts.sh` (a backend, a relay and three devices).

**Not built:** the Slack, Linear and Granola connectors (they would send the same facts),
a place for facts whose customer is
ambiguous, the assistant writing the summary, replying to a message from Lokus, opening an item
in the tool it came from, and limits on how fast one key may push.

### Any kind of thing, and logs (built; tried with a made-up survey company's data)

The push door also takes records that are not customers. `{"kind": "order", "id": "A-1042",
"set": {...}, "links": {"customer": "acme.com"}}` becomes `data/order/<name>.md` with `type:
order`, its `id`, and whatever was sent as properties: nested objects flattened
(`address_city`), lists of plain values kept as lists, lists of records counted (`items_count`)
and kept as a JSON block in the note. `links` become properties holding `[[links]]` to the
customer or to another thing (made as a placeholder if it has not arrived). A changed detail
leaves a history note; an `event` is filed under the thing. Each kind gets `data/<Kind>
list.md`, an ordinary table view. `crates/lokus-core/src/things.rs`.

`{"log": {"message", "level", "stream", ...}}` is appended to
`.lokus/logs/<stream>/<day>.jsonl`: not synced, two weeks kept, 20 MB a day per stream. The
assistant reads them with `search_logs`.

Not built: asking their system to do something (the door is one way), a page made for a kind
(things open as plain notes with properties), logs on teammates' devices.

## 5d. Tasks (built)

The team's work, kept the way customers are: one note each.

| Thing | What it is on disk |
|---|---|
| A task | A note with `type: task` in `tasks/`. Its file name is its title. Properties: `number`, `status` (backlog, todo, doing, review, done, or a word of the team's own), `priority` (urgent, high, medium, low), `assignee`, `customer`, `due`, `labels`, `link` |
| The board | A note with `view: tasks` |

- Each task gets the next number and is spoken of as `T-12`. `lokus_core::tasks::record` adds a
  task or updates one named by its number or its title, so recording the same task twice does not
  make two. The command is `tasks.record`.
- **The board** has a column per status and cards dragged between them; **the list** is the same
  tasks grouped the same way, one line a task in columns. A card shows the number, priority,
  customer, labels, due date and whose it is, and stays a card, not a form: the priority mark, the
  date and the person are themselves the controls (a date or a person not yet given shows its
  control when the card is pointed at or reached by keyboard). It is dragged from anywhere else
  on it, and its menu opens, moves or trashes it. A card stays where it was dropped: the task's note
  keeps a `position` number. The board only says which card was dropped above which
  (`tasks.record` with `before`); Rust reads the notes as they then are, works out the numbers
  and writes them. A card nobody has placed stands where its priority and number put it, so one
  drop writes one note. Only when the two cards around the gap share a number (a note edited by
  hand, two devices placing at once) are the cards sharing it on one side, whichever side has
  fewer, renumbered too: at most one note plus half the tied cards. When no number is left
  between two cards (some thirty drops into the very same gap), that column is numbered afresh,
  once. Drops are written one after another, in the order they were made. The order the
  cards stand in is decided in one place in Rust (place, then number, then path): the board
  takes its tasks already in that order (`tasks.list`) and a drop uses the same, so cards that
  share a place and a number stand the same way for both. A task's own page shows those as properties, changed in place, above its
  text, with a way back to the board.
- **Edit without leaving the board or list.** Priority, assignee and due date are changed on the
  card and on the list row: the priority mark is a drop-down, the person opens the list of people
  (or a typed name), the date opens a date field kept on Return or on leaving it and dropped on
  Escape, with a button to remove the date. Status is changed by dragging the card or from its
  menu. All are reached with Tab, and a viewer sees them disabled. They confirm only after the existing task writer succeeds; a failed change keeps
  the saved value alongside the attempted field/value and offers Retry or Cancel change. In-flight
  or failed inline edits keep their board open through note navigation, close and folder changes;
  Cancel discards only that failed inline intent, never shared text or a running write, and remains
  available to viewers. An unsaved open task must be saved first. The writer
  checks the field's original parsed value, not its normalized display, and changes only supplied properties in the latest file,
  preserving its body; explicit empty values clear a property. Clicked tasks are identified by
  their path, not by a possibly duplicated number.
- **Custom columns** use the board note's existing `order` property, an array of status names.
  A board whose `order` is written one entry per line is left as written: column edits there
  are refused with a message asking for the `order: [a, b]` form, rather than rewriting the list.
  Empty custom columns survive reload and sync. Names are lowercase, one line, up to 30
  characters; duplicate names are refused. Only empty custom columns can be renamed or removed;
  populated columns require moving their tasks first. Built-in columns remain. The board's
  editor changes this property through the same save path as its body, not a separate writer.
  Quoted names preserve commas, quotes, backslashes and Unicode. Existing cached properties
  rebuild automatically for corrected decoding, without rewriting notes or requiring user action.
- **Save feedback** distinguishes unsaved, saving, locally saved and failed writes on task pages
  and the board. A locally saved file is not a relay acknowledgement: offline edits can still
  be saved on this device. Failed shared updates stay queued with their dependencies for retry.
  Closing or replacing their tab, disconnecting sync or changing folders cannot discard them.
  Saves and task mutations identify their original vault; a delayed operation cannot write to
  a different folder's same-named note or shared document.
  Edits arriving while a folder opens refuse that transition and keep their sessions. The original
  native root is restored only if the opened target still owns it; a newer independent open is
  not overwritten. If restoration fails, selecting the original folder again restores ownership
  without resetting retained work. Reconnecting with pending edits requires the same captured
  root, server and workspace. Failed target construction leaves the original sync link running;
  stale conditional opens do not change the current root, link or remembered-folder settings.
  File and folder renames also capture the original vault: failed saves refuse the rename,
  private/shared writers reject another root, and stale completion cannot move a new vault's
  tabs or trigger caller follow-up. Tree refresh reads that captured root and discards results
  after the UI changes vaults. Shared rename preserves the existing document identity.
  Every core command a window sends names the folder that window shows: the bridge adds it to
  any call that does not carry one, and Rust refuses the call when another folder is open. A
  window left on its folder by a refused switch therefore neither reads nor writes the folder
  another window opened, whichever feature made the call. A call that captured its folder
  before waiting still sends that one. A window with no folder open sends none. A new folder
  made from the sidebar, a team invitation, a team brought to this computer or first-run setup
  is created and opened only after this window has saved its notes and the assistant has kept
  its reply in progress.
  Incoming sync events carry the serving vault's root: another vault's same-ID text, presence,
  rename, trash, role or new-data notice cannot change the retained session or current workspace.
  A shared document without a materialized file refuses local updates before changing sync state
  or the outbox. Pending words stay unsaved after peer deletion; Retry never resurrects the note.
- **Context actions and trash.** Right-click a task to open it, move it to another column or move
  that task to the vault trash; right-click a column to manage columns. These use the shared
  command-menu presentation and capture the clicked target, invalidating on context changes,
  including a board hidden behind Graph or a file. Delayed column actions recheck that visibility.
  Task pages also expose trash directly. The existing note trash operation retains open sessions
  until pending saves and deletion succeed. Viewer task controls are disabled.
- **Tied to customers.** A task with `customer:` shows under Tasks on that customer's page, and
  one can be added from there. A fact pushed through the data door may carry a `task`.
- **Kept in step by the assistant.** Its standing instructions tell it that when a customer
  reports a problem or asks for something it looks at the board first, updates the task that
  already covers it or adds one tied to that customer, labels it (bug, request, billing,
  question), and when what was said shows the customer may leave, labels the task `churn-risk`,
  raises its priority and sets the customer's health to at risk. It does this when asked ("bring
  the board up to date"), not yet by itself as messages arrive.

**Not built:** the assistant acting on new messages without being asked, sub-tasks, cycles or
sprints, estimates, a roadmap or timeline view, comments on a task, and reading Lokus 1's
`.kanban` files.

## 5e. First run, the start page, windows and layout (built)

- **Setup** (`ui/src/features/onboarding/`): shown once, in the first window. One question a
  screen; a small picture of their Lokus fills in as they answer. The last screen does the work
  in front of them: makes Documents/Lokus if no folder is open, creates `Customers.md` and
  `Tasks.md` when asked for, and writes "About this workspace" into `Assistant.md` so the
  assistant knows what they are here for. `Lokus: run the setup again` replays it. Someone
  with no model connected is asked to turn the assistant on: Sign in with ChatGPT, or a Claude
  or OpenAI key pasted right there (`ui/src/features/ai/Connect.tsx`, the same card the
  assistant's panel shows). The key is not sent to Settings for: Settings is not on screen
  until a folder is open.
- **Start page**: what shows when nothing is open. Cards ordered by what they said they use,
  their aim, the tools they named but have not connected, and their notes.
- **Windows** (`apps/desktop/src/windows.rs`): File, New Window (Cmd+Shift+N). Every window
  shows the same folder; tabs, panels and dialogs are each window's own. The theme and layout
  preferences follow across windows; Cmd+W goes to the window in front. If one window opens a
  different folder, all follow, because the core holds one open folder.
- **Layout** (Settings, Appearance): Spacing (roomy, regular, compact), Detail (essentials,
  balanced, everything) and what is on screen when Lokus opens. `styles/density.css`.

## 5f. Calendar (built; tried in the real app against a local stand-in of both providers, not yet the real services)

Lokus owns no calendar. It is a client of **Google Calendar** and **Microsoft 365** (Graph): the
provider keeps the events and sends the invitation emails, so a guest gets the same email they
would from Google or Outlook. The code is `crates/lokus-calendar` (it cannot be in `lokus-core`,
which has no networking); the screen is `ui/src/features/calendar`, loaded when first opened.

**Signing in.** Per person, in their browser, as a desktop app: PKCE and a one-time address on this
computer (`http://127.0.0.1:<port>/callback` for Google, as Google documents for desktop apps;
`http://localhost:<port>/callback` for Microsoft), the same way connections sign in. One sign-in
waits at a time: starting another ends the one before it and closes its address, so a sign-in
open in the browser is shown as such: the button gives way to "Waiting for sign-in…" with Cancel beside it, which ends the wait and closes its address; once the sign-in has succeeded the button is back at once, before the new calendars are read (a double click is one sign-in and one browser tab). Leaving the calendar, or putting the app away with Cmd+Q, ends a sign-in still waiting and closes its address (`calendar.account.cancel`). In the event panel a title or a guest too long for its line shows whole when pointed at, as on the grid: a title above its field, so the event's time stays in view, and only when it is cut; what a guest's line says follows their answer while it is showing. The sign-in is kept
in the OS keychain (`calendar:<provider>:<email>`), is renewed when it runs out, and never goes
through the Lokus server. A person can connect several accounts; each event is read and written
with the sign-in of the account it belongs to. Lokus's Google client id is in the code (it is public). Google also
gives a desktop app a client secret and refuses the sign-in without it, so that is given when the
app is built (`LOKUS_GOOGLE_CLIENT_SECRET`), as is the Microsoft client id
(`LOKUS_MICROSOFT_CLIENT_ID`); neither is in the repository, and a build without one does not
offer that provider at all: with one provider left, connecting goes straight to it, and with none
the screen says so in a sentence. This release is Google only: the Microsoft code is built and
switched off by having no client id. The release workflow
takes the secret from the repository secret of the same name on every platform and stops when it
is empty, so a release never ships without a calendar; a build made without it (a fork, a local
build) says only "This build of Lokus cannot connect a calendar yet.", with no invitation above it and no button. A released build takes everything
about a provider from when it was built and reads nothing about one from the environment it runs
in (ids, secrets, stand-in addresses); one function in `auth.rs` decides this. Only a development
build reads them at run time: `LOKUS_CALENDAR_GOOGLE` and `LOKUS_CALENDAR_MICROSOFT` point at a
stand-in (`checks/flows/mock-calendar.py`).

**The local copy.** `calendar.sqlite` in the app's own folder (not in a vault: a calendar belongs
to the person, not to a folder) holds accounts, calendars, events, changes waiting to be sent and
which note belongs to which event. It is derived: delete it and the events are read again. The
calendar draws from it, so it opens at once and works offline. While the app is open it asks each
provider what changed two seconds after the start, whichever screen is open, and then about once a minute, or every five seconds while a change is held back by a missing network or a request that got no answer, so it goes within seconds of the network returning (Google's sync tokens, Graph's delta links; when a
provider says the position is too old the calendar is read afresh). Nothing runs, and the file is
not made, until an account is connected.

**Changes.** Every change is written to the local copy first and put in a queue; the queue is sent
before anything is read, and a change the network refused stays queued and is sent by a later
minute. Only a connection that could not be made counts as offline. A provider that is busy or
broken (a 429, a connection that drops mid-answer, a 5xx on a read) is tried again after 1 and
then 3 seconds, or after the `Retry-After` it names. A change answered with a 5xx may have been
made all the same, so it is not sent again at once: like any change whose answer was lost, the
event is first read back from the provider and sent again only if the change is not there. A
reply is read back before its first send too, so one already given is not emailed twice; past that the change waits for a later minute (and
the account is left alone until a long `Retry-After` has passed). Only another 4xx is a refusal:
the change stays, the event shows one plain sentence (never the provider's own text) with "Retry"
and "Discard" (`calendar.event.retry`, `calendar.event.discard`), and later changes to that event
wait behind it. Discard first reads the event back from the provider and drops nothing when it
cannot be asked. A refused delete has no event left to show the choice on, so the event comes back
as the provider has it and nothing is left waiting. A sign-in the provider has ended
(`invalid_grant` on renewal) is forgotten, so the account shows "Sign in again". The assistant asks
each time before a retry, as for anything that emails people: creating, changing, sending, retrying,
deleting and answering an event always wait for a yes, also when the assistant is set to change
notes without asking, and are never offered as "Allow all like this" (the list is `EMAILS` in
`crates/lokus-calendar/src/commands.rs`; the window is told with each request). An answer that does
not come within 30 seconds, or is cut off, may still have been acted on. Before such a change, a
reply or a delete is sent a second time, the event is read from the provider and compared
(`sync::applied`; the queue row is marked in `tried` when it is first sent): what is already there
is not sent again, and an event that is gone counts as deleted. An answer already given is not
sent again, and a second delete is not queued while one waits. Replies follow one rule
(`Store::overtaken`): the latest answer to an event, or to a series, wins. A reply waits three
seconds before it is sent, and a newer one replaces every earlier one that is not on its way to
the provider at that moment; that one is followed by the latest and by nothing else. Answers
less than three seconds apart, online or offline, reach the organiser once, as the last one;
changed again while the first is on its way, twice at most. Answers more than three seconds
apart are separate answers and each is sent: four answers five seconds apart are four emails. A reply to one date
and a reply to the series are different things and both stay. Guests are compared by what the
change meant: the ones it added or made optional or required are so, and the ones it removed are not; a guest someone else
added meanwhile does not make it unsent. A change being sent is marked with the number of the
program sending it (`sending.by`); when that program is no longer running the mark is dropped at
the next sync, so a change cut off by a crash is read back and settled when the app next starts,
and one a second window is still sending is left to it (a mark whose program cannot be asked
about is dropped after five minutes, as before). A new event
cannot be made twice either: Google is
sent an event `id` of ours and Microsoft a `transactionId` (both the event's local id, which is in
the queue with the change), and a second send is answered with the event already made. That id is
chosen when the draft is opened and passed to `calendar.event.create` (`id`), which answers a
second create of the same draft with the first one's event; the send button is also off while a
create is on its way.

**What is sent back.** Google replaces an event's whole guest list, so every guest goes back with
their answer, and a reply reads the event first and changes only this person's answer. A Microsoft
description is read in full as text and written only when the person edited it. A repeat rule
Graph has no words for is not sent at all. Graph's Windows zone names are kept as IANA names.

**Guests and the one send.** An event with guests is never updated a keystroke at a time. The
first change holds the event as "Pending changes" (the panel lists what changed); any number of
further changes join it; then one "Send update" sends one request to the provider, which emails the
guests, or "Update without email" sends the same request telling the provider not to, or "Discard"
puts the event back. A new event with guests is the same with "Send invite". An event without
guests is sent as it is changed. The send block sits under the panel's rows, above Delete, so no
row moves when it comes and goes; just sent, it stays a moment with its buttons off and no words,
or says "Goes out when you are back online." while the change waits offline. What waits offline
or was refused is said in a strip of its own under the rows, so it covers none of them.
The guest, start and end fields have the system's correction, capitals and spelling off.

**The screen.** A small month, then accounts, calendars (colour, hide, default), team and
colleagues on the left; a grid of 1 to 9 days in the middle (keys 1 to 9; T today, J and K to move,
C new, F find a time); the event on the right, edited in place, or today's events and the
shortcuts when none is open. Opening the calendar folds the app's sidebar and the assistant away,
and leaving it puts them back. The screen is laid out by the room it has: the week never draws a
day narrower than 136 pixels (a week becomes 5, 3, 2 days, then one; another count becomes the
most that fit, and the menu names what is shown: "8 days", not "Week"; a week starts on the
locale's first weekday); an open event takes its own column while one such day still fits beside
it, and then the days in view stay the same ones, drawn narrower, so opening or closing an event
moves nothing (the open event's day is always among those shown), and only below that lies over the week, as
the list on the left does when it has no room, and then the assistant folds away while the event
is open and comes back when it closes, or as soon as the window is widened until week, event and
assistant all fit (from a 1260-pixel window with the assistant at its usual 360; not while a field is being typed in); the bar gives up key hints,
then words for icons, then "Today" (which stays in the days menu), and never the time zone, "New"
or the sync status. Overlapping events share the width as columns, as many as stay readable: a card is never narrower than 48 pixels (the colour strip, the gap and one short word such as "Hiring" or "Design" at the small size) and a third or later card is set beside the first two only while every card shown keeps the first word of its title whole (up to 64 pixels); the rest are behind "+N". A day is never narrower than 136 pixels, so it always shows at least two: two cards and "+1" hide less than one card and "+2". Of events with the same start and length, the one with the shorter first word is shown first. Which events a crowded time shows: the open event always (picked from the "+N", its card is drawn), then one in progress now (of several, the longer title, which says more), then the one just made here, then the order above. Where a group laid over a column has room for one card only (days under about 150 pixels), the open event has it and one in progress there is behind the "+N": a second card there would be under 48 pixels. A card's title takes the lines its height gives, broken between words only: the time has a line only when one is left over after the title, so it is dropped before any word of the title is cut, and a title is cut only when its card has no line left. A cut title always ends in an ellipsis: the last line gives up words for it, then letters. A title is never cut inside a word that would fit whole; a word wider than its card goes on over the next line with a hyphen ("Infrastruc-", "ture") and is cut only on the last. A hyphen the word already has is where it breaks and stays at the end of its line ("Team-", "Planung"); writing without spaces between words (Chinese, Japanese, Korean) breaks anywhere and takes no hyphen. Two cards side by side that would read the same though their titles differ end on the word that tells them apart ("…finance", "…legal"). An event is never set in a column that a later event is still laid over, where only a sliver of it would show; and one
widens into the columns to its right that are free while it lasts. An event that starts half an
hour or more after everything still going is laid over them, set in by one step and outlined in
the surface colour; when a group has no room for one more column, the event is laid over a single
column whose event began half an hour before it, one laid over a column widens into the columns to its right that hold nothing
while it lasts. Only what still has no room is behind a "+N" that
opens the list for that time. An event, a busy block and the line for the time now are set by the wall clock of the zone shown, so on a day the clocks change an event labelled 15:15 is at the 15:15 line. A drag moves an event by the same clock: an hour down the grid is an hour later on its label. Only a day seen under the pointer can be dropped on, and that is asked of what is drawn there, not worked out from where the days lie: the day itself, or what stands on it at its time (an event, a colleague's busy stretch, the "+N" of a full slot). Anything else drawn there is no day, whatever it is: let go over the hour labels, over the days' names or the all-day row, beside the grid, outside the window, or over an event's panel, a menu or the list of more lying over the days, the drag is given up, the event is drawn back where it was and nothing is sent; the days kept ready on either side for sideways movement are never a place to drop. The window says only how far along the wall clock the event went; Rust places it (`calendar.shift` for the picture while dragging, the same reckoning when it is saved). In the hour the clocks repeat when they fall back, a wall-clock time is two moments: the one nearer to where the event was, counted in real time, is taken, so the second 1:30 dragged a quarter down is the second 1:45. The line marking the time now is one pixel thin and drawn over the events, as Notion Calendar's is. The open event is drawn over the later ones, out to the day's
edge or to an event beside it that began with it, which stays in reach (one of three hours or
more stays where it is). The event panel
comes and goes over 140 milliseconds and a change in how many days are shown fades in over the
same; neither moves when the system asks for reduced motion. A new event starts only from a meant gesture, as in Notion Calendar: a drag over empty hours of five pixels or more (the hours dragged), a double click (half an hour from there), "New" or C. One click on empty hours starts nothing and writes nothing: it closes the open panel, but never a new event with something typed in it, which a later drag or double click moves to the new time instead of replacing. An all-day event is one bar across the days it covers; a double click in
the all-day row, or a drag across days, starts one (one click there starts nothing either), and the panel has an "All day" switch: switched off again, the event has the hours it had before it was switched on (half an hour at nine if it never had any); they are kept with the window's own choices (the days shown, the zone), the last fifty events, so they are there after a restart on this computer. They belong to the date the event was on and are dropped as soon as the event is seen with hours again, so an event made all-day somewhere else gets half an hour at nine, not old hours. The
time zone is picked from a list to type in, with the chosen zone, this computer's and the last
four used on top. A colleague's or teammate's busy time is a hatched block across the day behind
the events, with their initials while the pointer is on that day. The grid opens on the 08:00
line, with its label. A guest's answer is a badge beside their initials (going, not going, maybe,
no answer) and is written beside the name. An invitation not yet answered is an outlined box and
Y, N and M answer it; one answered Maybe is hatched and outlined in its colour, where one
accepted is a plain fill; one declined is a broken outline with its title struck through. The
dark look has one set of rules, whether the app or the system chose it (`--cal-dark`). What a
`title` says is shown in the app's own box: opaque, at most 280 pixels wide, wrapped, kept
inside the window. Where an event's calendar is chosen, each calendar has its account on a
second line. Opening an event keeps its day where it was: when the number of days changes, the
grid slides from that day's old place over the same 140 milliseconds. O opens the
meeting note. The panel shows times in the zone the week is shown in and names the event's own
zone only when it differs. An account that is signed out has a "Sign in again" button. Escape
closes the open event when pressed in the calendar with no field open; in one of the event's fields it gives up what was typed there and leaves the field, and only a second press closes the event; typed in the assistant, or anywhere else outside the calendar, it is not the calendar's key. Every window redraws what is
waiting when any of them changes the calendar. An event is a button: Tab and the arrow keys move
between events, Enter opens one. One invitation that reaches two connected accounts is shown once
(by its iCalUID; the organiser's copy). Deleting an event with guests asks once: "Delete and tell
N guests?", with "Delete without email" (not offered on Microsoft 365, which always emails a
cancellation). "All events" of a series is judged by the guests of the series, not of the date it
is done from: a delete asks, a change waits for "Send update". The question opens above the Delete button, which stays where it was, switched
off. Every group of choices that sends or deletes (this question, the send block, the meeting
note question, the assistant's approval card) ignores a click for the first half second after it
appears, and no longer however often it is clicked, so a double or triple click aimed at
what stood there before does nothing (`ui/src/shell/Settle.tsx`). A click the pointer was moved to make (more than four pixels since the buttons appeared) is meant for them and counts at once: "Send update" pressed a third of a second after a guest was added sends on that first click. A second click on Delete or on an answer while the first is at work is the same delete: one request, one email. Deleting an event without
guests hides it at once and shows "Deleted “title” · Undo" for five seconds (also Cmd+Z); only then is
the delete queued. One delete can be undone at a time: a second delete sends the first at once
and the line then names the second. Leaving the calendar sends it at once too. Closing the app within those five seconds keeps the event. Drag on the grid to make an event, drag an event to move it,
its lower edge to change its length. Replies are Yes, No, Maybe: one joined control under the person's own row in the guest list, the chosen answer filled.

**The event panel is a list of fields**, the same for an event and for a new one: time, date, "All day", time zone, repeat, guests, the meeting link, place, description, calendar. Every field is always there; an empty one shows its name in grey, each has a hover fill and is edited where it stands on a click. A time field takes only what a time is written with (digits, ":" and "am"/"pm"), in the order a time has them and no more than eight characters; a key or a paste that would make it anything else is refused whole and the field stays as it was, so nothing is ever picked out of what was typed. "am"/"pm" is honoured on either clock: "1:30 PM" on a 24-hour clock is 13:30. A time that says two things at once ("13:30 AM", "0:30 PM": an hour that no 12-hour clock has, with "am" or "pm" after it) is no time. Return or leaving the field with something that is no time puts back the time it had and sends nothing, and the length shown beside the times is only ever worked out from two real times. The date is picked in a small month and is never typed. What cannot be changed (someone else's event) has no hover fill and no pointer. A guest is two lines (name, then the address or "Organizer"), with the answer as a badge on the initials; an address too long for its row ends in "…" and is whole in the tooltip; the pointer or the keyboard's focus on a row shows "copy address" on its right. "Add guest" under the list suggests people while typing: those met in the events kept on this computer, most often met first (`calendar.people`, read from the local copy; no table of its own), and teammates. Enter on a whole typed address invites that address; a suggestion is taken with Enter only for a partial entry or after an arrow key chose it. A guest change under "All events" is made to the series' own guest list: who was added on the opened date joins it, who was taken off there leaves it, the series' other guests stay, and a guest of that one date alone stays on that date and is not invited to the rest. A date that keeps a guest list of its own (it was changed by itself before), the opened one or any other read so far, does not get the series' change from Google, so the same change is made on each such date as a change of its own that emails nobody. Those are put in the same queue of waiting changes before the series is sent, each marked as following it: they go only once the series' change has gone, are tried again after a failure, a missing network or the app closing like any other change, are dropped with it if it is refused and discarded, and each goes with the answers the provider holds for that date at that moment. While "All events" is chosen the panel shows the series' own guests and description (those most of its dates read so far carry, with what is held for the series), not the opened date's; "This event" shows the date's. A change made under "All events" is kept as what it does to the series (who is added, who is removed, who becomes optional or required, whether the notes change), not as this date's list: so a series guest who is not on the opened date can be removed from the series, a guest of this date alone can be added to the series, and a date's own roles are not copied to the series or back. Each date's own list gets that same change, made to the list the provider holds when it is sent, so two such changes waiting in a row both stay. On an invitation the field is offered only when the organiser lets guests invite others (Google's `guestsCanInviteOthers`); otherwise the panel says "Only the organiser can add guests" and the command refuses. An event kept before this was read counts as allowed, as Google's default is; the provider refuses if it is not. A guest added this way waits for "Send update" like any other change, and until it is sent the one who typed it can take it off again with the row's own remove button (`added` on the event names the guests the provider has not heard of); the provider's guests have no such button on an invitation. The tooltips of the time zone and of the description stand to the left of their row, as a guest's does, not over the row below. A change the calendar refuses (the mixed scopes above) puts the field back to what the event has. Reminders and visibility are not shown: neither is read or written yet.

**Descriptions.** A description from Google is HTML and one typed here may be markdown. `crates/lokus-calendar/src/rich.rs` turns either into blocks (paragraph, heading, quote, list item, code) of runs (bold, italic, underline, struck, code, link), which `calendar.event.get` returns as `rich`; the window draws those and never puts provider HTML into the page. Only `http`, `https` and `mailto` links survive, and a click opens them (`https`, `http` and `mailto`, nothing else) in the browser or mail program through the bridge. Scripts, styles, frames, images, event handlers and every other tag are dropped with what they would load. A markdown link's address may have spaces around it (`[mail]( mailto:a@b.test )`); they are not part of it. A no-break or other non-ASCII space inside an address from Google is the address's own and is written back as it came; only a plain space is written as `%20`. A click on a description that is one's own to change opens it for editing as readable text, never as tags: Google's HTML is shown as the markdown that reads the same (`source` from `calendar.event.get`; underline is `++words++`; a heading keeps its level; words that would read as marks, a literal `*x*` or `[a](b)`, get a backslash; a table is a line to a row with " | " between its cells). In the field Enter is a new line; leaving the field or Mod-Enter keeps what was typed, and no calendar key acts while it is typed in. Left unchanged, the description is kept byte for byte and nothing is written. Changed, the top-level pieces (a paragraph, a whole list, a table) that were not changed keep the HTML they had, whatever it holds; which those are is told by where they stand, never by looking for the same words: the run that reads as it did from the start and the run that reads as it did up to the end. What stands between them is written anew as HTML (headings, paragraphs, nested bulleted and numbered lists, bold, italic, underline, struck, code, links). One rule guards that: what is written anew must lose nothing. Every tag in the pieces it takes the place of must be one Lokus writes itself or reads as one of those (paragraph, `div`, line break, bold, italic, underline, struck, link, list, heading, quote, code, a bare `span`), with nothing on it but a link's address or a direction (`dir`, which text pasted from Google Docs carries on nearly every paragraph, and which the rewritten paragraph is sent without, as before), and written back they must show the same in the field. So lines Google's editor wrote (`a<br>b`, `<div>` lines, a link, bold) are changed freely, and are sent as paragraphs. Anything else in the changed part (a table, a picture, a colour or any other attribute such as `style`, `start` or `class`, two numbered lists one after the other) is refused with a plain message and nothing is sent; the description stays as the provider has it, and the words around such a piece can still be changed while it stays between the unchanged runs. The message names where the change can be made ("Change it in Google Calendar", or Outlook for a Microsoft account), stays for as long as its length takes to read (four seconds at least, 75 milliseconds a character) or until it is clicked, and what was typed stays in the notes field, to be copied or put right; Escape gives it up. Pieces only taken out are not written anew, so taking out a whole paragraph, list or table is never refused for what it held: the runs before and after go out as they were and the piece is simply absent. The one such change refused is a guess: of two pieces side by side that read the same and do not look the same, one taken out could be either. A numbered list that says where it starts (`start`) is shown from that number. A piece that says nothing (a spacer, a picture, a table that holds only pictures) rides with the words before it, so those words are not changed here. Under "All events" the notes typed are read against the series' own notes, not against those of the date that was opened: a table only that date has does not stop a change to the series' words. Emptying the whole field empties the description. A finer rule (a table changed cell by cell, a paragraph changed beside a coloured one in the same run) is not in the app; it is kept on branch `devin/1796014118-calendar-notes-matcher` until it can be shown right. Character references (`&eacute;`, `&nbsp;`, `&#233;`, `&#xe9;`) are shown as the characters they stand for, and stay as they were in what is not changed. What is typed is always read as markdown: a typed "<script>" is words and is sent as words. A description that was never HTML is kept exactly as typed. A tag ends at the first ">" outside a quoted value, so a broken link leaves no stray characters. The parser is this crate's own, about 800 lines: the workspace has no HTML or markdown parser a Rust crate can use (`html5ever` is there only underneath Tauri and needs a tree builder besides; the editor's markdown reader is in the window, where logic may not live), and a sanitising dependency would be heavier than what it replaces.

A new event not yet made is kept while the calendar is left for another tab, with what was typed in it, and is open again on coming back (in the window's memory only: quitting the app drops it). **One rule for a new event with something typed in it:** it lives in the window, beside the events, and nothing but she herself ends it: "Discard" in its own panel, or its being sent. Opening a saved event, closing that one (Escape, the cross, a click on empty hours), N, the arrows, J, K, T and `?` all leave it. While something else is open, or nothing is, it stays on the week at its time as a card with a dashed outline and no bar, whose tooltip adds "New, not sent yet"; a click on that card opens it again with what was typed. A teammate dropped on the week, or a time found for people, joins that new event: it takes the time, the teammate is added to its guests, and its title, notes and other guests stay. A click on empty hours while a saved event is open closes that event and makes nothing. A new event with nothing typed in it is dropped as before when anything else is opened or the panel is closed. Delete chosen from the right-click menu of the event already open is asked on the very draw the choice causes and then forgotten: nothing is left for a later draw to act on. Under "All events", `calendar.event.get` says who is in the series' list only by what was typed here and not sent (`whole.added`): each of those has its remove button, also one who was already on this one date, and taking her back leaves the other unsent guests and this date's own list as they were. Once it is being sent it is no longer kept: coming back while it is on its way, or after it was made, does not open it again, and one that could not be made comes back under the id it was tried with, so sending it again makes one event. Removing a guest twice within half a second removes one: the row below slides under the pointer. A guest's row has no tooltip of its own, for it says the name, the address and the answer; a name or address too long for the row is said whole over that same line, inside the panel, never over another guest. Undo after a delete or a move is offered for five seconds and says so ("5 s", and a line that runs out); after that Cmd+Z does nothing. A menu opened from a button at the foot of the panel ("Other ways to finish") opens above the button when there is no room under it, so it never lies over the button or over Delete.

**What this round of the audit added.** The view chosen (Week, 5 days, …) is never changed by the window: when not all its days fit, as many as do are drawn from the day in view and the picker still names the choice. Fewer days than a week start on the day in view, so "5 days" on a Sunday is Sunday to Thursday with today first (Notion Calendar's help describes the same thing: a number of days chosen with ±, moving from the day in view). At narrow widths the list on the left stands beside the week only while the week keeps 600 pixels with it; the week then shows fewer days, and the list never lies over the hours or the title. The time-now line is the label's full red on today (2 pixels) and a fainter red on the other days (1 pixel), over the cards. The two icon buttons beside "Synced" have a tooltip each and are drawn pressed while their side is open: the list icon shows today's events and the shortcuts, the calendar icon shows the small month and the calendar list. A right-click on an event opens the app's own menu (Open, "Copy link" when the event has one, Delete for one's own events, which asks the usual question when guests would be told); a right-click on a calendar in the list opens that calendar's menu ("Make default" unless it is, Hide or Show, colours). The web view's menu is never shown on either. Dragging an event shows "Moved … Undo" for five seconds; Undo (or ⌘Z) puts the old times back as one change, and nothing is emailed by either. A description typed in lines with a tag in it (`<b>`, `<i>`, a link) is read as lines of markdown with the tags as marks, so its line ends stay and `**bold**` is bold; a description made of blocks (`<p>`, `<br>`, lists, tables) is HTML as before. The event panel takes its room over 140 milliseconds, so the day columns glide narrower and wider (at once when the Mac asks for less motion). Hours are written in 12 or 24 hours as the Mac is set: the desktop app reads "24-hour time" once at start and gives it with `calendar.status` (`hours24`), because the web view's locale does not carry it; when it is not set, the language's own habit applies. `?` shows the shortcuts beside the week, the left and right arrows turn the days as K and J do, and N opens the next timed event from now in the copy kept here, up to a year ahead, and turns the days to it when it is not among those shown; it says "No event coming up" only when there is none (on an invitation N stays the answer "No"); none acts while a field is typed in. A month view is not built. A new event with something typed in it is not lost to a key or to another event: N does nothing while it is open, the arrows, J, K, T and `?` leave it open, and opening another event leaves it on the week, a click away; closing the panel is what discards it. The month named over the week and the small month are both the month of the first day shown, however many days fit (a week from Sunday November 29 is November at every width). One invited may take back a guest she has just typed under "All events" as under "This event", her other unsent guests staying. In a description that is a table, a cell that reads as it did keeps its HTML when the cells either side are changed, and a cell that opens with a link is still read as a cell.

**Sides and movement.** The list on the left (180 to 360 pixels) and the event panel (280 to 480) are resized by dragging their inner edge, neither past what fits: the week keeps 600 pixels, so an event beside the week stays beside it through the whole drag and its edge stays in reach, and a width kept from a wider window is shown narrower in a smaller one; a double click puts the usual width back, and the widths are kept with the window's other choices. The line of each hour begins at the first day's left edge: the column of hours has no line behind its numbers. Two fingers moved sideways, or the wheel with Shift, move the days across: they follow the fingers exactly, one pixel for one, and what the trackpad sends after the fingers lift carries them on; the column of hours and the corner over it stay, the month named above follows each day as it passes, and once nothing more comes for 90 milliseconds the days come to rest on a day, eased over 240 milliseconds. Which day is decided by how far they were moved and how fast they were still going, together (`restAt` in `ui/src/shell/glide.ts`, with the one length of time and the one easing, for any screen to use): a short quick flick goes on a day, a slow small move goes back. Where the person asked for less motion the days are put on their day with nothing moving, and still follow the fingers. A movement keeps the direction it began in: one that began up or down scrolls the hours and never moves the days, one that began sideways never scrolls the hours; neither starts, moves or opens an event. Days left by hand need not begin on the week's first day; the arrows, J and K then move on by their unit from there, and Today or a day picked in the small month show a whole week again. For this the week is drawn with as many days again either side of the ones seen, moved as one row. Among the hours each day is a sheet of its own and keeps its place for as long as it is drawn (the places go round, and a day that has gone round is moved on by the width of them all). A day is a whole number of pixels wide, the same for its name, its all-day place and its hours, and the pixels left over (fewer than there are days seen) widen the column of hours: every row is then moved by whole pixels of that one width (`turnedBy` in `Grid.tsx` for the places gone round), so a day cannot stand apart from its name, and no sheet is drawn anew for a part of a pixel. (A day a fraction of a pixel wide left days that had gone round up to 10 pixels left of their names; moved by fractions instead, every sheet was drawn anew as each day passed.), so as each whole day is passed the days begin a day on and the one new day is all that is drawn; the hour lines are each day's own. Coming to rest is put frame by frame, the way a hand moves the days, and the accounts are asked again only once the days have lain still. The frame in which a day is passed draws that day anew (the week's render, its layout and the one new sheet) and is sometimes longer than two frames: measured in the Mac app with made-up finger and momentum movements, 30 swipes with flings of 1,400 pixels, 7,199 frames: median 17 ms, the worst 49 ms, 5 frames over 34 ms in 3 of the 30 swipes, 4 of the 5 within 55 ms after a day was passed. While an event is dragged nothing is selected, whatever words the pointer passes over. However else the days are turned (the arrows, Today, the small month, J and K), they are drawn at once from the copy kept here, with nothing sliding: the window keeps the events of four turns either side of the days shown and reads further on as the days are moved, so no empty day comes into view; the answer for days since turned away from is dropped, and an open event stays open, read by itself once it is further away than that. The small month starts its week on the same weekday as the grid. The time now is a red label in the hours column, written and set as the hours are, read again as each minute begins; an hour's own label within 14 pixels of it is not shown. Its line starts where the days do, faint across the days shown and full on today, with no dot, and nothing red crosses the hours. The app's own sidebar button in the tab bar is the only sidebar button: the month and the calendar list are shown and hidden by a calendar button among the bar's controls on the right. The small month's name and the days' month stand on one baseline, and the zone, "All-day", the hours and the time now all end 8 pixels from the hours column's right edge. Hover and pressed states change over 80 milliseconds; nothing moves when the system asks for reduced motion.

A double click on Delete of an event without guests is one delete: the second click, which lands on the grid where the panel was, starts no new event. "Add Google Meet" or "Add Teams
meeting" asks the provider for a link. Each event keeps its own time zone and the grid is shown in
any zone. A repeating event is changed, answered or deleted as "This event" or "All events".
Changes waiting for "Send update" have one scope: while a date has unsent changes for this event
only, a change to all events is refused ("This event has unsent changes for this event only. Send
or discard them before changing all events."), and the other way round, so a change to one date
never reaches the series. An event opened with changes waiting for all events opens on "All
events", so the panel names what "Send update" sends. Cmd+Enter sends the draft or the waiting change only when pressed in the
calendar, or with nothing focused when the last click or focus was in the calendar: after anything outside it (the assistant's box, one of its buttons, a tab, the sidebar) it is not the calendar's key.
"All events" answers the series: a date answered on its own keeps its own answer, every other
date takes the series' answer, and the panel shows the series' answer while "All events" is
chosen. An answer the series already has is not sent again. After "Send update" the block that
held it stays where it was, with nothing left to press, until the pointer leaves it.

A guest change under "All events" is kept as what it does to the series (who is added, taken
off, made optional or required), not as the opened date's list, and is made on the series' own
guests as the provider holds them when it is sent: one request to the series, which sends the
email. A date that keeps guests of its own (the opened one or any other kept on this device)
does not follow the series' list at Google, so the same change is made there too: one request
per such date, each a row of its own in the existing queue behind the series' change, sent
without email, with every guest's answer as the provider holds it then, and retried like any
other change after a failure, a restart or time offline; the series' request and its email are
never sent again for it, and a date on which the change makes nothing sends nothing. A guest who
is only on one date stays on that date only. A series change that still waits can be taken
back: that is a second change, sent after the first. A change tried once with no answer is taken
as made only when making it again on the provider's list would change nothing. One who is
invited, where the organiser lets guests invite, may add a guest to the series under "All
events", also one who is already on the opened date alone; taking a guest off, changing who is
optional, or any other field stays the organiser's, refused with nothing sent.

**Other people.** A colleague's busy times come from the provider (Google `freeBusy`, Graph
`getSchedule`): times only, and only for people whose calendars the account may see. Across
companies, where no provider can see everyone, each member's app writes their own busy times for
the next 14 days into the team folder, `Team/Availability/<email>.md`: frontmatter (member, name,
emails: the first connected account's address only, updated) and a list of `start/end` lines from
the calendars that are not hidden. **No titles, guests or places are written.** The
existing team sync carries the file; the calendar lists each member with how long ago theirs was
written. An unchanged file is rewritten at most every ten minutes. Drag a member onto the grid to
start an event with them as a guest; "Find a time" lists the first times everyone picked is free
(weekdays, 09:00 to 18:00 in the shown zone), from team files and provider answers together;
"Block this time on…" puts a plain "Busy" event on another connected account.

**Notes and the assistant.** "Meeting note" makes `Meetings/<date> <title>.md` in the open folder
with the event's time, guests, place and link filled in (the title is the file's name and is not repeated as a heading), and remembers which event it belongs to,
per folder. In a team's folder the note syncs to the team, so the first ask is answered with one
line saying so and the note is written when the person confirms.
The briefing is the day's events in order. Every calendar command is offered to the assistant as a
tool when an account is connected; those that write (`writes: true`) go through the same approval
as any other change, so an invitation or an event change is asked about first unless approvals are
turned off in the assistant's settings.

| Command | Does |
|---|---|
| `calendar.status` | accounts, calendars, what is waiting |
| `calendar.account.add`, `calendar.account.cancel`, `calendar.account.remove` | connect (browser sign-in), stop waiting for one (the assistant asks first, as for any change), disconnect |
| `calendar.calendars.set` | hide or show, colour, default |
| `calendar.events`, `calendar.event.get` | read the local copy |
| `calendar.event.create`, `.update`, `.delete`, `.reply` | change an event |
| `calendar.event.send`, `.discard`, `.retry` | send or drop an event's held changes; try a refused one again |
| `calendar.sync` | send the queue, read what changed |
| `calendar.busy` | people's busy times from the provider |
| `calendar.next` | the next event with hours after now in the local copy, a year ahead; none when there is none |
| `calendar.shift` | where a drag of so many wall-clock minutes puts an event; changes nothing |
| `calendar.people` | people met in the events kept here, for suggesting a guest (read when an event is opened, not on every refresh) |
| `calendar.team.publish`, `calendar.team` | write own busy times to the team folder; read everyone's |
| `calendar.find_time`, `calendar.block` | common free times; a "Busy" block on another account |
| `calendar.note`, `calendar.briefing` | the meeting note; the day's briefing |

**Before the real services.** Google: registered by the owner (a desktop app, in testing, with named test
users); Microsoft: not registered, and not for this release (the owner's call, 2026-11-28). On Google, calendar scopes are "sensitive", so until the app is verified people see an
"unverified app" screen, at most 100 people can use it, and a test user's sign-in ends after seven
days; verification is free and takes days to weeks. Microsoft: registration is free; work accounts
may need an administrator's consent unless the publisher is verified. Not built: booking links,
recording and transcription, iCloud, phone.

## 6. Sync and the server (built, M3)

Client-server; no peer-to-peer. Three places, each owning one thing:

| Piece | Owns | Built on |
|---|---|---|
| Accounts | Who you are: sign-up, sign-in, sessions | Supabase Auth |
| Relay | Workspaces, members, invites, every note's edit log, attachments, and a record of who changed who may do what | Our own small Rust service (axum + `yrs`), one SQLite file |
| Device | The notes themselves, as plain files, plus rebuildable sync state in `.lokus/` | `lokus-sync` |

The relay runs as a single binary or container with a volume. The hosted one is described in `deploy/relay/README.md`. It never interprets a note: edits
are opaque CRDT updates. The app's editor binds to a Yjs document and passes updates to the
engine in `lokus-sync`, which writes the file.

**The relay's tables**

| Table | Holds |
|---|---|
| `workspaces` | id, name, who created it and when |
| `members` | workspace, user, email, role, when they joined |
| `invites` | code, workspace, role, who made it, when it runs out, whether it was cancelled, who used it; for one sent by email: the address, the name the owner goes by, when it was last emailed and how often, the key its email carries, and when the person it names pressed Join on its page |
| `updates` | the edit log: a running number, workspace, note id, the edit, who made it and when |
| `blobs` | attachments under the hash of their bytes, with size, who stored them and when |
| `audit` | who changed who may do what; kept even after a workspace is deleted |
| `ingest_keys` | keys a team's own systems push customer facts with: a hash, a name, who made it, when it was last used |
| `inbox` | pushed facts waiting for a device to write them into notes, and which device has taken each |

Once a note has 200 stored edits they are folded into one row. A note's text is whatever its
edits add up to; that is the cloud copy.

A note arriving at a path where this device already has a file of its own never overwrites it:
the local file is kept beside it as "name (local copy)" and synced too. The one exception is a
local file that already holds exactly the arriving text (the starter notes every new vault
begins with): it is the same note, so it stays where it is and nothing is kept twice.

Two people who each make a note of the same name while apart (two "Untitled" notes written
offline), or who each rename a different note to the same name, have two notes, and both are
kept. Every device that may edit gives the name to the same one of them and names the other
beside it, "name (local copy)", so no text is merged or lost. A viewer's device decides nothing
for the team: it shows the second note once an editor's device has named it. A note the viewer
made itself, which the team has never seen, is the one that steps aside there. A tab open on a
note that sync moves goes with the note.

A shared note whose tab is behind another still takes what teammates type. Its tab shows that
text the moment it comes forward, and a click on the tab already on screen changes nothing.

A device that was away can get several renames as one change (two notes that swapped names, a
note given the name of one that was deleted). The note in the way steps aside until its own
move is made, so neither file is written over and sync does not stop. Everything it missed
about names is taken in before it touches a file, so it never names two notes apart that the
team has since moved or deleted: said late, that word could win and undo theirs. What it
made while away goes out the same way, as where its notes are now and not each place they have
been, so a note made as "Untitled" and given its title offline never meets a teammate's
"Untitled".

**Who may do what**

- Roles are owner, editor and viewer per workspace. Per-folder permissions come later.
- An owner invites (one person per code, good for seven days, cancellable), changes roles,
  removes people and can delete the workspace. Anyone can leave. A workspace always keeps at
  least one owner.
- A device signs in with its Supabase token, verified against the project's published keys (or
  its shared secret). The token is the socket's first message, never part of its address.
- The role is looked up when the socket opens, not per edit, and looked up again the moment that
  person's place changes: a removed member's open sockets are closed at once and a changed role
  applies at once.
- A socket does not outlive its sign-in. The app hands each fresh account token (about hourly)
  to the running connection; a socket that is not renewed is closed a minute after its token
  runs out. The account library renews by itself only in a window that is on screen, so the
  connection asks for the sign-in every 20 seconds (`renew`), which renews one that is about
  to run out. A connection turned away for a sign-in that ran out (`unauthorized`) does not
  end: it says so (`signin`), keeps scanning the folder, and connects again the moment a new
  sign-in is handed to it. Only `forbidden` (not a member) ends a connection.
- A socket that has gone silent is not trusted. The app asks the relay to answer every 20
  seconds; after 50 seconds of hearing nothing (a laptop that slept, a network that changed) it
  drops the connection and opens a new one, and what either side missed arrives then. A check
  that itself came late (the app was held still: the computer slept, or the system rested it
  in the background) is not counted as the relay's silence: the relay is asked first, and a
  connection that is still good carries on with no gap. While
  what it missed is still arriving the wait is ten minutes: that comes as one message, heard
  only when all of it is here, and a team's whole history over a slow link takes longer than 50
  seconds. That one message may be up to 1 GB; the 16 MB a websocket takes by default
  refused a team's history once it had grown past that.

**What the relay refuses**

- Note ids that are not a UUID or `manifest`, edits that are not well-formed updates, presence
  messages that are not a short string, and workspace names that are not one short line.
- More than 25 MB in one attachment, more than 5 GB of attachments in one workspace
  (`LOKUS_WORKSPACE_BYTES`), more than 50 open invites, more than 50 workspaces per owner.
- A socket that sends more than about 200 edits a second is slowed down, not cut off.
- Every statement to the database passes its values as parameters.

**What a device refuses**

Another device can only name a place inside the vault. A path that would leave it, follow a link
out of it, or reach into `.lokus/` is skipped and reported; it never stops the rest of sync.

A vault's sync state belongs to one workspace. Pointed at a different workspace, the device
drops that state and publishes the vault afresh, so nothing from the old workspace leaks into the
new one. Only one sync engine runs on a vault at a time: a second one (another window, the
command line) is told the vault is already syncing. A burst of local edits is sent as one batch.

**Which team, which account.** A folder can be called anything and two teams can share a name,
so a team folder is shown by its team's own name and size wherever it is named: the top of the
sidebar ("Clean", "4 members"), each entry of the workspace list (with "folder Clean 2" beside
it when the folder is called something else) and the Team page ("Clean · 4 members"), which
also says "Signed in as <email>" (on a relay of one's own with a typed token: the person that
relay knows the token as, and the team is asked for with that token). A folder is never shown
as a team: a team this account is not in, whose name the folder did not keep, reads "A team's
folder". A team with nobody else in it reads "Only you". The names and
sizes are asked of the relay (`/v1/workspaces` and each team's members;
`ui/src/features/teams/teams.ts`) when someone signs in, a folder connects, the list is opened
or the members change. Share is refused when the account is already in a team of that name,
whatever the case of the letters: the page says so and offers "Open <team>", which opens that
team's folder. The check is the app's, on the signed-in account's own list; the relay still
lets another account make a team of the same name, and that account's folders then show their
own team and size.

**Where people manage it.** Settings, Team page: create or join a workspace, see who is in it,
change a role, remove someone, invite by email and cancel invitations, leave or delete.
There is no separate team window, and no way to stop syncing: a member's folder syncs.

**A folder stays in its team.** The team a folder belongs to is kept in the folder itself,
`.lokus/team.json` (the relay, the workspace, the account last connected and the team's name
as last heard, kept only for showing;
`crates/lokus-sync/src/team.rs`, the only code that writes it). A folder can be handed to
anyone, so it holds no token: a token typed for a relay of one's own, and the fact that this
computer connected the folder to that relay, are in the app's own `relays.json` (readable by
the person only; `apps/desktop/src/sync.rs`). A folder naming a relay that is neither the one
built in nor one in that file is not connected by itself, so the account's sign-in is never
sent to a relay a received folder chose; it reads "Sync stopped" with Reconnect. The file is
read only as a plain file in a plain `.lokus`, and written as a new draft moved into place, so
a link left in a received folder is never read or written through. It
goes where the folder goes, so a moved or renamed folder is still its team's, and it is there
when the window's own storage is not. What earlier versions kept in the window's storage
(`lokus.sync:<folder>`) is moved into the folder at the next start and removed from the
window. Two things take it away: the member pressing Leave or Delete, and the relay's own list
of that member's teams no longer naming it. Nothing else does: a sign-in that ran out, a
connection turned away, a relay that is down or answers with an error, a token that could not
be fetched all leave the folder in its team, and whatever kept it from connecting is tried
again every five seconds and whenever the window is returned to or someone signs in. A folder
in a team is never given to another (`sync_keep` refuses), and its Team page never offers
Share, Join or Reconnect: it shows the team, and what the connection is doing. The one thing a
person can be asked for is a sign-in that is truly gone: the sidebar and the Team page then
read "Sign in again", one button, and after signing in the same folder connects to the same
team. An account that is signed in but is not in the folder's team is told so in those words,
with its address: "<email> is not a member of this team" on the Team page and in the workspace
list, "Not a member" at the foot of the sidebar, and one button, "Use another account". The
folder stays its team's (so it is never offered Share or Join, which is how a second team of
the same name was once made), and nothing typed in it is sent until an account in the team is
signed in. Only the account the folder was last connected with can make it private by being
left out of the relay's list; a folder with no account recorded is never made private that way.
A sign-in that merely could not be renewed just now (no network, the account service
down) is still shown as signed in and reads "Offline". A relay of one's own that turns its
typed token away is the only case left that reads "Sync stopped", with a place to type another.

**The account sign-in is one file the app owns** (`account.json` beside the app's settings,
readable by the person only), not the window's storage. The account library reads it each time
it wants the sign-in and writes it whole on every renewal (`account_kept`, `account_keep`), so
two running copies of Lokus renew one sign-in: a renewal key works once, and a copy renewing
with a key the other had already spent made the account service end the sign-in for both. A
sign-in an earlier version kept in the window is moved into the file at the next start and
removed from the window. The app never removes the file itself; only signing out, or the
account service refusing the renewal key for good, does.

**The app never changes the open folder by itself.** Only the person does: by picking one,
by joining an invitation "in its own folder", or by leaving or deleting the open folder's team.

**Leaving, deleting, being removed.** When Leave or Delete succeeds, the connection ends, the
folder stops being the team's, is taken off this device's workspace list and the app shows the
next workspace on the list, or the start page when there is none, where the same one sentence
is shown (`dropWorkspace` in `ui/src/shell/workspace.ts`; `vault_forget` also closes the folder
when it is the open one, so the next start does not open it again). The folder and its notes
stay on disk, and the page and the notice say so. On another member's device, when its
connection is refused as not a member, it asks the relay which teams the person is in, as the
account the folder was last connected with. If this team is not among them the folder stops
being the team's and says so once; it stays open and on the list, as a private folder
(`teamGone`). A team folder that is not open is told the same at the next look for teams. No
answer from the relay, or an answer for another account, decides nothing. A
folder with words that could not be written to disk stays open with the words on screen and
says the save failed. The note
editor is one object for the life of the window, and the page it sits on comes and goes with
the folder, so the editor is put onto each new page (`attachEditor`).

**Seeing sync fail without asking for a log.** Through the analytics bridge
(`trackSync` in `ui/src/bridge/analytics.ts`) the app sends `sync_connected` (role),
`sync_offline` and `sync_refused` (the reason) and `sync_first_pull` (edits, seconds from
connected to pulled), each with the app version, the platform and the team's id. Each distinct
event and reason goes once per team, and that memory outlives a reconnect: a relay that is down,
or a connection that comes up and drops every three seconds, is one event per reason, not twenty
a minute. It starts again only after a connection that held (its first pull is in and it stayed
up 30 seconds), so a later failure is said once more. The same thing still repeating an hour
later is sent again with `suppressed`, the number of repeats held back. Leaving or deleting a
workspace from this device is not a failure and sends no `sync_refused`. The memory is in the
window, not on disk. Reasons have paths and file names taken out and anything shaped like a
sign-in replaced; no note, title, path or token is sent. The opt-out covers these too.
`sync.log` on the device is unchanged.

**Not built:** end-to-end encryption (whoever runs the relay can read the notes; see the
decision log), attachments in a bucket, and limits on ordinary requests per account.

Checked by `crates/lokus-server/tests/relay.rs` against a real relay on a local port, and by two
scripted flows: `checks/flows/sync-devices.sh` and `checks/flows/live-coedit.sh`.

Device and relay exchange only what the other is missing; after that edits are relayed live.
Cursors and presence pass through memory and are never stored. Each outgoing cursor, name,
removal and new-peer reply carries its shared note's original vault root; the native boundary
checks the captured connection's engine and drops stale presence rather than forwarding it to
another folder's team. Presence delivery remains best-effort and cannot change note save state.
A personal vault is local-only
by default; turning sync on makes it a one-person workspace on the same pipeline.

### Files that are not notes (built; tried in the real app with a ChatGPT-plan model)

A vault holds pictures, PDFs and CSVs beside its notes, and they sync like any attachment.

- **Looking at one.** Clicking a file in the sidebar opens it in a tab: a picture as a picture,
  a PDF in the system's own PDF view, a CSV as a table (first 1,000 rows), a text file as text.
  Nothing is edited there. `file.read` hands a file over whole and `file.text` gives its words
  (a PDF's text through `pdf-extract`), in parts for a long one.
- **Attaching to the assistant.** The + in the message box, a drop or a paste puts a file with
  the next message; "Ask about this" on an open file does the same. A file from outside is
  first kept in `attachments/`, so the conversation can be reopened and a teammate has it too.
  The conversation stores only the file's place (`{type: "attachment", path}`); what the model
  is sent is made for each request in `lokus-ai/src/files.rs`: a picture as a picture (all
  three providers), anything with words as up to 24,000 characters of them, the rest read with
  `read_file`. A picture over 4.5 MB is named and left out.
- **Files the assistant makes.** `create_file` writes a CSV, an SVG chart or a text file;
  `create_pdf` writes a PDF from text laid out like a note (`file.pdf`, Latin letters only, since
  it uses the fonts every reader has). Both ask first. What was made shows as a card under the
  reply, a picture as itself, and opens in a tab.
- **Not built.** Pictures made by an image model; looking at a picture already in the vault
  without it being attached; scanned PDFs (no text in them); editing a CSV in place.

### Several people's assistants in one workspace (built; tried with two devices on a local relay)

Five people in a workspace means five copies of Lokus, each with an assistant and each with its
own connections. Three things keep that from becoming five of everything.

- **The same thing recorded twice is one thing.** A message or issue is filed under the id its
  source gave it, so two assistants recording the same Slack message write the same note.
- **One meeting is one record.** Each person's recorder gives the same meeting a different id,
  so a meeting is matched by customer, day and title; a second person's notes are added to the
  first record under their name (`ingest::same_meeting`).
- **One look per workspace.** Before a scheduled look a device asks the relay for the turn
  (`POST /v1/workspaces/{id}/looks/claim`); one is granted per interval and the rest skip. A
  look asked for by hand is not held back. Findings live in the vault's `noticed/` folder,
  which syncs, so everyone sees what the one look found, and dealing with a finding deals
  with it for all.

Not handled: two people acting on the same finding at the same moment; a meeting whose title
differs between recorders.

### In the menu bar (built; tried in the real app on a Mac)

The assistant's looks run on a timer inside the app, so an app that quits with its window stops
looking. Lokus therefore stays: closing the window or pressing Cmd+Q hides the window and the
Dock icon and leaves a mark in the menu bar (`apps/desktop/src/background.rs`). The mark's menu
opens Lokus, asks for a look now, or quits it for good, which is the only real quit. A number
beside the mark says how many findings need the person. Once a minute the shell tells the
hidden window the time has moved, because the system slows a hidden window's own timers; the
window decides whether a look is due. "Keep Lokus in the menu bar" under Settings, Assistant
turns all of it off. Not built: a system notification when something is found; starting Lokus
when the computer starts.

### Workspaces and the switcher (built; tried in the real app)

A workspace is a folder. A person can have several (one for a team, one for school) and
nothing is shared between them. The shell keeps the list of every folder opened in Lokus
(`vaults.json` beside `last-vault`; a folder that is gone drops out). The workspace's name at
the top of the sidebar opens the switcher, after Notion's: the open workspace with Settings
and Invite people, the others with their team's name and size on the shared ones, invitations waiting with a Join
button, and "Add workspace", which makes a folder of that name in Documents. A new workspace
is private; sharing it is one step under Settings, Team. Every window still shows the same
workspace: switching in one switches them all.

**A team comes by itself.** Being in a team is enough to have it on a computer.
On sign-in, when the app starts and when its window is returned to, the app asks the relay
which teams the person is in (`GET /v1/workspaces`); each one with no folder on this computer
gets a folder in Documents named after it, added to the workspace list as that team's
(`bringTeams` in `ui/src/features/teams/invites.ts`). It syncs when it is opened; it is opened
by itself only for someone with no folder open. Nobody is asked. The rules that keep it
safe:

- It never lands in a folder holding files, nor in one that syncs with another team, nor
  where a plain file has the name: each is passed over for "name 2", "name 3". A person's
  own notes cannot reach a team this way, nor one team's notes another. Folders are told
  apart as the disk spells them, so teams "sales" and "Sales" get "sales" and "Sales 2".
- A connection is asked for one folder by name (`sync_connect`'s `root`) and refused when
  another is open by then, so a folder opened in the same instant is not taken for the team's.
  It is looked at again at the moment the connection starts, and opening a folder ends any
  connection begun for the last one: none runs behind a folder it was not asked for.
- A folder that already synced with this team here is used again, so asking twice makes
  nothing twice.
- The folder on screen stays on screen: the team's folder is made beside it (`vault_make`)
  and a notice says it is in the workspace list. A team that cannot be given a folder does
  not hold up the others.
- Nothing turns a team's syncing off, and nothing has to be pressed to start it. A folder
  that synced with a team before (its `.lokus/team.json`, or failing that its
  `.lokus/sync.sqlite`, names the team; `sync_team`, `sync_bound`) is connected again when a
  member opens it. "Sync this vault here" is left only for a relay of one's own, which knows nobody
  until its address and token are typed. Creating a team (Share) and joining by invitation
  stay the person's own acts.
- A folder kept for a team the person is no longer in stops being the team's (see
  "Leaving, deleting, being removed").
- One connection is open at a time, the open folder's. The others sync when their folder is
  opened from the switcher.
- First-run setup chooses the first folder itself; teams are brought when it closes. With
  no relay or no sign-in nothing is made and nothing is said; it is asked again later.
- A team folder opened while signed out starts syncing when the person signs in.

### Inviting by email (built; tried in the real app against a local relay with a stand-in mail service; no real email has been sent yet)

An owner types an address under Settings, Team. The relay emails that person from
`noreply@lokusmd.com`; they press Join on the page the email opens, and the workspace comes to
every computer where they are signed in to Lokus with that address. Nobody copies or pastes a
code, and someone who pressed Join on the page is not asked again inside Lokus.

- **Sending.** `POST /v1/workspaces/{id}/invites` with an `email` makes the invite and sends
  it through Resend's HTTP API (`crates/lokus-server/src/mail.rs`). The relay needs
  `LOKUS_MAIL_KEY` and `LOKUS_PUBLIC_URL`; without them it sends nothing and says so, and
  invites go out as links as before. A reply to the email goes to the owner who invited.
- **The email** (`assets/invitation.html`) says who invited whom to what, as what, with one
  button and the three steps after it. It is the app's own colours, light and dark.
- **The link** opens `/join/{code}` on the relay: the same facts, a Join button, the installers
  for the newest build (both kinds of Mac, Windows, Linux; the reader's own system first, with
  the one thing that system asks when opening it), which address to sign in with, and the code
  for someone who signs in under another.
- **Join on the page.** The link in the email carries a key (`?k=`, `invites.agree_key`) that
  the owner who sent the invitation is never shown. With it the page has a Join button, which
  posts to `/join/{code}?k=...` and only notes that the person the invitation names said yes
  (`agreed_at`): the page is signed in to nothing, so nobody joins there. `GET
  /v1/invites/mine` hands `agreed_at` to Lokus, signed in with the invited address, and Lokus
  uses the invitation without asking (`lookForInvites`, one look at a time), then `bringTeams`
  gives the workspace a folder as for any team the person is in. In first-run setup it is the
  person's first folder and the question "join, or set up my own first" is not put. Opening
  the link says yes to nothing, because mail programs open links by themselves. Without the
  key (the owner's copy of the link, an email sent before this, a bare link with no address)
  there is no button and the invitation waits inside Lokus as before, so an owner cannot put
  a workspace on someone's computer for them. A copy of Lokus from before this
  (2.0.0-alpha.11 and older) does not read `agreed_at`: it shows the invitation with its Join
  button, as it always did.
- **Waiting.** Someone who signs in without pressing Join on the page is still asked inside
  the app: `GET /v1/invites/mine` gives the invitations addressed to the signed-in
  person's email. The app asks on sign-in and when the window is returned to (at most every
  ten seconds). In first-run
  setup it is the step after signing in, and joining skips the questions about pages (those
  are the team's). Afterwards it is a card, and stays under Settings, Team if put away.
- **Where the workspace lands.** A folder that holds anything of the person's own is never
  merged into a team silently, and "anything" is every file sync would send: notes, code,
  pictures, PDFs, whatever is in it and its folders whose name does not start with a dot,
  less the two pages the app makes by itself (the customers and tasks views) while they are
  byte for byte what it wrote. The assistant's page is not exempt: what setup writes there
  is the person's own answers. That is one count, made in Rust
  (`lokus_core::vault::own`, reached as `vault_own`), which stops at 1,000 files so a huge
  folder does not hold the card up ("more than 1,000 files") and at 5,000 things looked at,
  so a folder of nothing but folders does not either (it counts as holding something). With
  the number comes a mark of which files they are (their paths, sizes and times of last
  change) and, when there is exactly one, its name, which the choice shows; a folder that cannot be read
  counts as holding something. The card offers a new folder in Documents (the default) or
  the open folder, saying how many files would become the team's; Join asks Rust again, and when the folder no
  longer holds what the card said (another number, or other files: the mark differs),
  nothing is joined and the card says what it holds now. The same asking-again guards the
  second press of a typed code and Continue on first-run's folder question. The count is
  read when the card is drawn, while Settings, Team is open and when a file changes with
  either in view, as well as at the moment of joining. The open folder is used
  only when the person pressed it while that folder was open; opening another folder puts
  the choice back to the new one, and joining counts again, so a file that arrived since
  the card was drawn sends the team to its own folder. The new folder is the one
  `bringTeams` would give the team: named after the workspace, or "name 2", "name 3" when a
  folder of that name holds files (a setup page too: it may have been written in) or is
  another team's, so a private folder that happens to
  share the team's name is never the one joined. A code typed under Settings, Team in a
  folder holding the person's own files joins the team and gives it such a folder too, as
  does one typed while another folder was being opened (on a relay of one's own nothing is
  connected then, and the page says so and keeps the relay typed; a relay and token typed
  while signed out are dropped when the person signs in with the page open, so neither the
  account's sign-in nor the typed token is sent to a relay they were not typed for); on
  a relay of one's own, where a team has no folder of its own to go to, the button says
  how many files joining here shares and wants a second press. First-run setup makes the
  team's folder the same way; a folder picked there says how many files in it become the
  team's, and a folder picked while the question was still about the person's own notes is
  dropped when the question becomes the team's (an invitation agreed to meanwhile): the
  choice goes back to the team's own new folder. Settings, Team says how many files Share, or syncing the folder with a team,
  gives away, and in a team's folder that holds files and no notes it says how many files,
  not "nothing is here yet". The one folder joined with nothing asked is a folder already this very
  team's, open with an account that was not in it.
- **Limits.** One live invitation per address per workspace (a new one replaces the old); not
  to someone already inside; 60 emails a day per account; the same one again after a minute.
  A person's name is not printed if it looks like a link or an address, and everything typed
  by a person is escaped.
- **What it rests on.** "Waiting for you" trusts the address in the sign-in, so email
  confirmation must stay on in Supabase. The code in the link still works for whoever holds
  it, once, as before. Saying yes on the page takes the key that only the email carries.
- **Not built.** A `lokus://` link that opens the app from the email (the app has no link
  scheme yet); telling the owner when an invitation is declined.

### Attachments (built)

Files that are not notes (images, PDFs) are not merged. The manifest records each path's content
hash; the bytes are stored on the relay under that hash (`PUT`/`GET
/v1/workspaces/{id}/blobs/{hash}`, 25 MB limit, in the same SQLite file); each device fetches what
it lacks. A local file is never overwritten by a different one: it is kept beside it as
"name (local copy)". Pasting or dropping a file into a note saves it in an `attachments` folder
beside the note and links it.

### Keeping `.md` files and the CRDT in step

The hardest part. Rules, taken from the Obsidian plugin Relay, which hit these bugs first:

1. A file's content enters the CRDT exactly once; after that only minimal diffs are applied.
   Never delete-all and reinsert.
2. Never write to disk while the note is open in the editor.
3. An outside change is three-way merged against the last synced text. A true conflict becomes a
   conflict file.
4. Do not publish local files until the first server sync completes, or stale devices bring
   deleted notes back.
5. Normalise line endings for diffing only; the file on disk keeps its own.
6. The text in a note's document always uses `\n`. Beside it the document carries one word,
   `crlf` or `lf` (map `meta`, key `eol`): the line ending of the file on the device that last
   put an edit of its own into the document. A device that has no file of the note yet creates
   it with that ending, so a note written with `\r\n`, with or without a final newline or a
   byte-order mark, arrives byte-identical. A file that exists is never rewritten because of
   this word: a device keeps the endings its own file has, whatever a teammate's file has, so
   a person who rewrites a note with other endings changes only their own file and those made
   after it. A document without the word means `\n`, which is what a build before this one
   writes and reads; notes already synced with `\n` stay so. Mixed endings and a lone `\r`
   are not carried: such a note arrives with `\n`, and the first edit by anyone unifies it on
   the device that wrote it too.

### Releases and news (built)

The relay also answers every copy of the app, signed in or not: `GET /v1/app/update/{target}/{arch}/{version}`
(the newest build for that platform, or 204) and `GET /v1/app/news` (posts, newest first). Tables
`app_releases (version, platform, url, signature, pulled)` and `app_news (id, body, at)`.
Publishing needs `LOKUS_PUBLISH_KEY`. The app installs a download only if it carries our
signature for that version. The window's side is `ui/src/features/updates/`; the steps a person
goes through, how to publish, and what was tested are in `docs/releasing.md`.
Published-build and in-app update checks are recorded there by version and platform; they are
historical evidence, not acceptance of a later release.

## 7. Plugins (built)

A plugin is a folder in the vault, `.lokus/plugins/<id>/`, with a `manifest.json` and its files.
`docs/plugins.md` is the guide for writing one; `examples/plugins/word-count` uses every part of
the API.

- **Isolation:** each plugin runs in a sandboxed frame with its own null origin. Its files are
  served by the app over `lokus-plugin://`, with a content-security policy built from the
  manifest, so a plugin can load only its own files and reach only the network hosts it declared.
  It has no access to the main window, Tauri, the filesystem or the app's storage.
- **One API:** the frame gets a `lokus` object that sends messages to the app. Every request is
  checked against the manifest's permissions: `vault:read`, `vault:write`, `editor`, `net:<host>`.
  Each core command is marked read, write or private (`core.commands`); private ones (plugins,
  index, anything about the app itself) are never reachable from a plugin.
- **Contributions,** all declared in the manifest so the app can show them without running the
  plugin: commands, views (the plugin's own page in the side panel), settings (a schema the app
  renders), slash-menu snippets, and tool servers for the assistant.
- **Manifest:**

  ```json
  { "id": "", "name": "", "version": "", "apiVersion": 1, "main": "main.js",
    "permissions": ["vault:read", "net:api.example.com"],
    "contributes": { "commands": [], "views": [], "settings": [], "snippets": [], "mcpServers": [] },
    "activation": ["onStartup"] }
  ```

- A plugin loads when one of its commands or views is first used, unless it asks for `onStartup`.
- Plugins are installed from a folder, start switched off, and show their permissions in plain
  words in Settings before they are switched on.
- One API and one integer `apiVersion`. No second "trusted" tier.
- Not built: editor decorations from plugins, install from a URL, a marketplace, plugin-to-plugin
  calls.

Checked by `checks/flows/plugins.sh`, which installs a hostile fixture plugin in the real app and
confirms that everything it must not be able to do is refused.

## 8. AI and MCP (built; MCP discovery and workflow reads tried with GitHub; helpers, web search and research tried with a stand-in model)

`lokus-ai` holds all of it; the UI is a chat panel and a settings section.

- **Bring your own key.** The key lives in the OS keychain. Every provider call is made from
  Rust, so the UI and plugins never see a key. `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` are read
  as a fallback, which is how the command line and the scripted flow supply one.
- **A key says what it is for.** Connected from the assistant's panel or the setup screens it
  is the provider's own: tried at the provider's own address, and once kept, an address typed
  earlier and its model stop being used. Typed in Settings it belongs to the address shown
  beside it: tried there, and kept only while that provider and address are still the saved
  ones. At the provider's own address a key is kept only once the service has answered with
  its list of models. At an address typed in Settings the same holds, with one exception: a
  service that has no list of models (it answers 404 or 405, as some local and proxy servers
  do) cannot confirm a key, so the key is kept and one quiet line says it could not be checked.
  A key that is refused (401, 403), cannot be tried, gets any other answer (a 500, a 400), or
  that the keychain will not keep changes nothing: the address, model, provider and earlier
  key stay as they were. Every change a window makes to these settings (a switch, the address, the model, the
  provider, a connection) is sent as that change alone (`ai_settings_change`): Rust lays it over
  the file as it is saved at that moment, one change at a time, so no order of two actions, in
  one window or two, puts back a field neither of them changed. The provider, its address and
  the model go together, and Rust keeps them so: a provider is sent alone, and Rust drops the
  address typed for the one before and its model (the model stays between an OpenAI key and a
  ChatGPT plan with no address in use); a model or an address is sent with the provider and
  address the window was showing, and when those are no longer the saved ones nothing is
  changed, the window says so and shows what is saved. The model picker follows a change
  made in another window and drops a list made for the old provider or address.
  While the keychain is asking, the address is already out of use (so the new key can never be
  sent there); if the key is then not kept, the address, model and provider go back, and
  anything else saved in the meantime (automatic edits turned off in another window) stays.
- **Three wire formats:** Anthropic's Messages API for Claude (default model Claude Opus 5.5), the
  OpenAI Responses API for OpenAI itself (a key or a ChatGPT plan), and the OpenAI
  chat-completions format for any compatible service at another address. Conversations are
  kept in one shape and translated on the way out.
- **The address belongs to one provider.** It is typed for a compatible service; choosing
  another provider drops it, so a ChatGPT sign-in or a Claude key is never sent there.
- **The chosen model stays with its provider.** Connecting the same provider again, or going
  between a ChatGPT plan and an OpenAI key, keeps the model; any other change of provider, or a
  typed address, clears it and the provider's default is used.
- **Tools, in three groups.** Reading the vault (search, read a note in parts, list one folder,
  backlinks) never asks. Changing it (create, edit by exact-match replace, move, set a property)
  waits for the person to allow it unless they switch that off, as does any tool-server action
  not marked read-only. Acting on the app (open a note at a heading, show the graph) never asks;
  the window carries these out. Every result is capped, and a cut result says how to see the rest.
- **Context.** One loop, one conversation, added to until it nears the model's limit (see
  Compaction below). Each conversation starts with a
  briefing that then never changes: the date, the shape of the vault, and the person's standing
  instructions from the note `Assistant.md`. Each message carries a small `<app_state>` block
  (open note, selection); the open note's text is attached only when it is new or has changed.
  Note text and tool results are treated as information, never as instructions.
- **Compaction** (built; tried in the real app with a stand-in provider speaking all three
  formats, not with a real model). The connected model writes a summary of the conversation
  so far (`lokus-ai/src/compact.rs`), and the conversation carries on from that summary plus
  the most recent turns (about 24,000 characters of them, fewer for a small model; the cut is
  never between a tool call and its result, and never after a request still being worked
  on). `/compact` asks for it by hand, and whatever
  follows it (`/compact keep the pricing decisions, drop the debugging`) is given to the model
  as what to keep and what to drop, overriding the usual rules. The summariser reads each attached
  file's text as the model was sent it, not only its name, so a note can keep what is only in a file. It also happens by itself: when
  the provider's last count is at 80% of the model's limit the next message is preceded by a
  compaction, and a request the provider refuses as too long is compacted and sent once more;
  either way the pending message is sent, and one quiet line says earlier messages were
  summarised, once the provider has taken the shorter request (not when it refuses that one
  too). Only what is sent to the model changes. The conversation file keeps every
  message as it was sent (`earlier`, beside the shortened `history`), and the chat shows them folded under "Earlier, summarised" above the summary. A
  compaction that fails or is stopped changes nothing, and a summary that cannot stand for
  what it replaces is a failure: one the model declined to write (stop reason `refusal`), a
  reply with no non-empty `<summary>…</summary>` block (the request asks for the summary
  inside those tags and only what is inside is kept, so an apology is not taken for a
  summary and a one-line summary is not refused for its length), and one no shorter than
  what it replaces or itself past the 80% mark. The summary request is made the way
  every other request is (`chat::turn`), so a ChatGPT sign-in that has run out is renewed
  and the request sent once more. The desktop app lets one compaction run per workspace and
  conversation, so a second window is turned away. A compaction applies only to the
  conversation as its file stands: the window reads the file first and, when another window
  has added to it or compacted it, shows that instead and summarises nothing; and the writer
  of the file (`chats.save` with `seen`, the `updated` of the file worked from) refuses a
  summary made from a file that has moved on since. Every save of a conversation names
  `seen`, an ordinary send's too: two windows that both sent in one conversation used to
  overwrite each other's turns. A send refused this way reads the file, puts its own turn
  after the other window's, and saves again, before the model is asked, so neither turn is
  lost and the message is sent once, with the other window's turns in front of it. A line
  that only says a compaction did not happen ("already being compacted", "could not
  compact", "added to in another window") is shown in that window and never written to the
  file, and a compaction that did not happen writes nothing at all.
  A provider that never answers is waited on as for any other request.
  Checked by `checks/flows/compaction.sh`, which drives the running app.
- **Context used.** The chat box always shows how full the conversation is ("58% of
  context"): the input tokens the provider itself counted on the last reply, against the
  model's limit. Limits are a short table by model in `compact.rs`, read from the
  providers' own pages on 2026-11-26 (the Claude models listed there with 1,000,000, by name,
  and 200,000 for Opus/Sonnet/Haiku 4.5 and older; GPT-5.4 to 5.6 1,050,000; GPT-4.1
  1,047,576; GPT-4o, o1-mini and o1-preview 128,000; o1/o3/o4-mini 200,000; a ChatGPT sign-in
  272,000 for GPT-5.5 and 5.6). Where a provider caps what may be sent below the window the
  cap is the limit: GPT-5 to 5.3 and the GPT-5.4 mini and nano have a 400,000 window of which
  a conversation may fill 272,000, so 80% of 400,000 would never have come.
  `LOKUS_CONTEXT_LIMIT` overrides it, and a model the table does not name (a new Claude name
  included) or a model at another address has no known limit. Nothing is estimated: a
  provider that sends no count shows "Context unknown", an unknown limit shows the count
  alone, and automatic compaction then relies on the provider's refusal. Clicking the meter
  or `/context` shows what the space goes to (messages, the summary, tool results, attached
  notes and files, the workspace briefing, the instructions, the tools on offer) as shares by
  length of text, which are labelled as such, with a Compact button.
- **Slash commands.** A "/" at the start of the message box lists the commands that carry a
  `slash` name in the one command registry (`/compact`, `/clear` for a new conversation,
  `/context`); arrows, Enter, Escape and typing to filter work it. Only a command that takes
  words (`/compact`) keeps what follows it; words after one that takes none (`/clear the
  cache folder`) make it an ordinary message, so nothing typed is thrown away. They are the same named
  commands the palette and `lokus app` run. A message that starts with "/" and names no
  command is sent as written.
- **Skills.** Something the person wants done the same way every time is written down once as
  a skill (`crates/lokus-core/src/skills.rs`): one Markdown file named after it, a `when:` line
  saying when it is used, then the steps. The workspace's are in its `.lokus/skills/`, the
  person's own for every workspace in `.lokus/skills/` of their home folder; neither is
  synced, and the workspace's wins on a shared name. `skills.list`, `skills.read`,
  `skills.save` and `skills.remove` are the commands. Every conversation is told the names
  and when each is used, never the steps: the assistant reads one with `use_skill` when a
  message starts with `/name` or asks for what the skill is for, and writes or deletes one
  with `save_skill` and `remove_skill`, which are asked first like any change. The "/" list in
  the message box shows skills after the commands; picking one writes `/name ` to be sent;
  a skill named like a command is not listed there, since that word is the command. A
  workspace skills folder or skill file that is a link is refused, so a workspace cannot
  point the assistant at files outside it. Nothing runs a skill by itself. Not tried with a real assistant yet.
- **Conversations belong to the workspace they were had in.** Each is a file in that folder's
  `.lokus/chats/` (never synced), so Earlier conversations lists only the open workspace's,
  the briefing's "recent conversations" are that workspace's, and both hold after a switch
  and after a restart. Nothing is kept in one place for all workspaces, so a conversation
  from before stays in the folder it was had in and is found there; none is moved or copied.
- **Unsent drafts.** Closing and reopening the assistant keeps the entire message: text,
  explicitly picked @ notes/folders and attached files. Each conversation in each workspace
  has its own draft in this window's memory; Earlier conversations also lists messages not
  sent yet, so New chat or a workspace switch leaves them reachable. Deleting a conversation
  clears its draft. Sending empties the box the moment the message joins the conversation,
  not when the answer ends, so what is typed while a reply streams is a new draft. A failure,
  stop or model refusal puts the sent message back in the box, unless something newer has
  been written there. Sending waits for file imports.
  An import belongs to the draft and vault where it started, even if the panel closes or the
  conversation changes. If its vault is no longer open when the write starts, it reports an
  error rather than writing into the new workspace. Drafts are not synced, shared between
  windows or kept after an app restart. Imported files remain ordinary vault files when
  removed from a draft or when a conversation is deleted.
  Switching conversations or starting New chat saves unfinished reply progress before
  leaving. Opening another workspace from this window waits for its captured transcript
  save; a failed save refuses the switch. A workspace change already completed by another
  window or initial setup may lose the latest unsaved reply text; its draft is still retained
  and no transcript is written to another workspace. Stop also cancels while context is
  loading, before a provider request starts. Late loads/replies cannot undo a newer choice
  or reopen a deleted conversation.
  This window declines new sends and additional workspace switches until its current switch
  finishes or fails; drafts and imports remain with their conversation. A pending deletion
  cannot be re-saved by the switch. Failed deletion keeps the draft and reply progress for retry.
  While the current conversation's deletion is unresolved, New, opening another conversation,
  carrying on from a shared conversation or Noticed, and an ordinary workspace switch are
  declined with a message. This keeps recovery available if deletion fails; it does not block
  resetting the panel after a workspace change that has already completed elsewhere.
- **MCP:** tool servers over HTTP through the official Rust SDK (`rmcp`), added by address in
  Settings or contributed by a plugin. A server that asks for sign-in gets it: "Sign in" opens
  the browser, the app catches the redirect on a local port, and the SDK keeps the tokens fresh.
  The initialize handshake advertises the SDK's latest initialize-compatible protocol, not a
  newer protocol that no longer supports that handshake. A saved bearer token takes precedence
  over OAuth for that server; OAuth-only servers keep their existing sign-in and refresh path.
  Tokens live in the keychain (in memory until the app quits if the keychain is unavailable).
  Not built: local (stdio) servers.
- `lokus ai --vault DIR q=...` asks one question from a terminal.
- **Sign in with ChatGPT** (built; never run against OpenAI). A third provider choice that uses
  the person's own ChatGPT Plus or Pro plan with no key. OpenAI's developer pages (read
  2026-11-12) say plan usage is open to open-source apps that run on the person's machine, which
  is what Lokus is; registration is automatic on first sign-in. The flow is OAuth with PKCE and a
  redirect to `127.0.0.1`; requests go to the Responses API with `store: false`. A refresh token
  works once, so the sign-in is renewed by one request at a time; it is dropped only when the
  sign-in service refuses the refresh token and the keychain holds no newer one, never because
  the service was unreachable, busy or silent for 20 seconds. A second copy of Lokus on the same
  computer may have spent the token a moment earlier: the refused copy looks in the keychain for
  up to 22 seconds (a little longer than that copy's renewal can take) for what it saved and
  uses it. A copy that holds no sign-in asks the keychain again before saying so (unless the keychain refused to be read), so a sign-in
  made or renewed in another copy is picked up without a restart. When ChatGPT answers 401 to a request
  (a long answer can outlive its token), the sign-in is renewed and that request sent once more;
  a second 401 is shown as an error and the sign-in is kept. A renewal that has
  started runs to its end even when the answer is stopped, so the new refresh token is always
  saved; if the person signed out meanwhile, they stay signed out. If Lokus ever
  ships a hosted or paid build, that build needs OpenAI's separate approval.

Checked by `checks/flows/assistant.sh` against a stand-in provider and tool server
(`checks/flows/mock-ai.py`): the full loop in both formats, a declined edit, a refused key. The
flow's stand-in sign-ins go to a keychain of their own (`LOKUS_KEYCHAIN`), not the app's.
Not built yet: compaction of very long conversations.

### Working on its own (built; tried on a real workspace)

`ui/src/features/noticed/` wakes the assistant while the app is open: on a timer (hourly unless
changed in Settings, Assistant), 90 seconds after a customer fact is pushed in, and with any
note in `watches/` marked `type: watch` (`every:` minutes) added to what it looks for. A look is
an ordinary request with one difference: every tool that would change something is refused.
What it finds goes through two tools into the vault's `noticed/` folder (synced with the
team). The list in a window is the open workspace's: opening another workspace takes the
previous one's findings down at once and reads the new one's, without waiting for the window
to be looked at again.

- `report_finding`: a plain statement, the one thing recommended, up to three facts with their
  sources, an `action` it can carry out later, and the kind of `situation` with no names in it.
  The tool refuses anything longer than a glance.
- `suggest_note_change`: text for a note, shown on that note as a suggestion until added or
  dismissed.

The list stays short: at most 30 things wait, none for longer than 14 days; past either, the
oldest are removed when the next one is reported (one still true is noticed again). In a
conversation the assistant reaches the list too: `list_noticed`, `edit_noticed`,
`clear_noticed` (some or all; dismissed unless told to forget) and `set_what_to_notice`, which
keeps what the person wants to be told about under "What to notice" in `Assistant.md`. While
that section is there a look reports only what it lists. The last three change something, so
they are asked for like any change and refused during a look.

"Do it" hands the action to the assistant in the open, where each change is asked about, and
writes what was chosen under "How we handle things" in `Assistant.md`, which every request and
every look is shown. This handoff belongs to the conversation and workspace it opened. If
the person changes conversations or workspaces, starts another reply, or stops it before
the reply starts, the delayed action is canceled. A draft typed in that same conversation
stays unsent while the original action proceeds. Recording the choice and refreshing the
findings use the original workspace; a resolution that fails before the choice is recorded shows an error and does not start the action; if the choice was recorded and only writing what was learned failed, the error is shown and the action still starts. A choice already recorded is not undone when the later handoff is canceled.
Not built: looking while the app is closed, system notifications, a
team's own admin API as a connection (it works today only if that API is offered as an MCP
server), GitHub.

### A team's own API (built; tried on Clean's real staff API)

Settings, Connections, "Your own product's API": a name, an address, a key (kept in the
keychain, sent as a Bearer token) and a few words on where to start. `crates/lokus-ai/src/own_api.rs`
offers the assistant `api_get` and `api_send` whenever one is switched on, and tells it each
system's name, address and starting point. The path is joined to the address and checked to
still lead there; redirects are not followed; plain http is allowed only for this computer.

### What a request is made of

Every request carries the instructions, a briefing about this workspace, the conversation, and
the tools. Lokus's own tools (16) are always there. A connected service's tools are offered
directly only while all of them together stay under 40,000 characters; past that they go on a
shelf: the instructions list each by name with one line, and the assistant calls `load_tools`
for the ones it needs. Tools a conversation has used stay loaded for the rest of it. Each
request's make-up is measured and sent with its trace (`chars_tools_<service>` and so on).

### Connections

**A connection belongs to one workspace**, the folder it was made in: a tool server (named
service or one added by address) and a team's own API alike. Two workspaces can each connect
their own Slack or GitHub; connecting, replacing or disconnecting in one changes nothing in
another, and a new workspace starts with none. The assistant's model, its key and the ChatGPT
sign-in are the person's and stay the same in every workspace.

- **Which workspace:** the folder's own id, a random value in `.lokus/id` made the first time
  it is needed (`Vault::id`). It goes with the folder, so a folder that is moved or renamed
  keeps its connections. It is never synced: each computer's copy of a shared folder has its
  own. A folder copied by hand carries its original's id, so the copy and the original share
  connections on that computer.
- **Settings:** the one `ai.json` keeps, beside the model, `workspaces`: folder id → that
  workspace's `mcp` and `apis`. `Config::seen_from` is the only reader and `Config::put` the
  only writer (`Config::change` lays a window's change over the saved file and hands it to
  `put`); the window is shown one workspace's list with the folder it is for and sends
  that folder back with every change, so a change made during a switch lands where it was
  shown.
- **Keys:** the same keychain service; the account carries the folder's id, not its path:
  `mcp:<name>@<id>`, `mcp-oauth:<name>@<id>`, `api:<name>@<id>`. Never in a file or a log.
- **A request** takes the open workspace once (`ai_send`): its notes, its plugins and its
  connections go together, and a question asked in another folder is refused. Tool servers are
  connected per request, so nothing is held over from the workspace before.
- **Installs from before this:** at the first start, each connection in the top-level `mcp`
  and `apis` lists is given to every workspace on the computer and marked as `shared`: it goes
  on using the keychain entry it already had (`mcp:<name>`, no id). Nothing in the keychain is
  read, copied or removed, so nobody signs in again and no prompt appears. One sign-in is
  shared rather than copied because a copied browser sign-in dies the first time another copy
  refreshes it. A workspace that connects again, updates its token or disconnects gets its own
  entry (or none) and stops sharing; the old entry is removed when the last workspace has let
  go. Nothing else is ever written to the top-level lists or to an entry without an id.
- **With no folder open** (first-run setup) a connection waits under a place of its own
  (`workspaces["-"]`, keys `…@-`), and it and its keys move to the next folder that is opened
  (`Config::settle`). It never touches a sign-in that workspaces share.
- **Going back to an older build loses them:** a build from before this reads and writes only
  the top-level lists, so it shows no connections, and its first ordinary settings save (a
  model change is enough) writes the file without `workspaces`. Every workspace's connections,
  inherited ones included, then have to be connected again.

A connector is a tool server (MCP) that a service runs itself. Settings, Connections lists them
by name: Connect signs the person in with that service in the browser (or asks for its supported
personal access token) and the assistant gains
its tools, named `mcp__<id>__<tool>`. Each can be switched off or disconnected. Anything that
changes something asks first unless the person has turned asking off.

The list is `lokus_ai::catalog`: an id, a name, an address, and whether a person can connect
today. Checked against the live servers on 2026-11-13:

| Ready now | Waiting for Lokus to be registered with the service |
|---|---|
| GitHub (personal access token), Linear, Notion, Granola, Sentry, Jira and Confluence, Stripe, Intercom, Zapier, Slack (in the workspace its app was made in; see `deploy/slack/`), and iMessage (on a Mac; read on the computer, see below) | Gmail, Google Calendar, Google Drive, Asana, HubSpot |

**iMessage** is the one entry that is not a tool server (`lokus_ai::imessage`). Messages keeps
every conversation in one SQLite file, `~/Library/Messages/chat.db`, and macOS lets an app read
it only once the person has given that app Full Disk Access. Connect opens a screen that says
so in one sentence and tries to read the file: if it can, Connect saves the connection among
the workspace's others (name `imessage`, no address, nothing in the keychain); if it cannot,
the screen says Full Disk Access is needed, with a link to that list in System Settings and
"Check again". The assistant then has one tool, `mcp__imessage__messages` (optional `chat`,
`search`, `limit`: 30 messages by default, 200 at most), which returns the newest messages
oldest first, each with its time, conversation and writer. It reads only: the file is opened
read-only, the tool never asks, and there is no way to send. The tool is on offer only in a
conversation the person is in: a look the assistant takes by itself (Noticed, `unattended` on
the request) is not given it, so private messages are never read with nobody asking. `chat`
and `search` are matched as written ("_" and "%" are not wildcards). The permission is looked at again
on every read, so access taken away later is answered with the same sentence rather than a
failure. A message whose words Messages kept only in its styled form (`attributedBody`) is
still read; reactions are left out; an attachment is shown as `[attachment]`. People appear as
the number or address Messages has: names from Contacts are not read. On Windows and Linux the
entry is listed as "Mac only" in Settings and is not offered in first-run setup.
`lokus imessage [chat=] [search=] [limit=]` prints what the tool returns. Verified on macOS 26
against a made-up `chat.db` built from the real schema, and against the real (empty) file
without Full Disk Access; never against an account with real conversations.

GitHub's [official remote MCP instructions](https://github.com/github/github-mcp-server#remote-github-mcp-server)
support a personal access token without registering the host app; browser OAuth still needs a
registered GitHub or OAuth app. First-run setup and Settings reuse the same GitHub Connect
screen: it asks for one token, links to
GitHub's token creation page, and checks tool discovery before saving it in the existing OS
keychain (`mcp:github@<workspace id>`). The token's repository access and permissions determine what works;
Lokus neither widens them nor copies a token from another app. Checking uses only the entered
token, never an older token or OAuth grant, and times out after 20 seconds. Cancelling that check
or leaving the screen saves nothing. Saving requires the keychain; a rejected token or failed
save never reports success. A token replacement stops if the old credential cannot be read;
if saving settings fails, the previous token is restored (or the new one removed). A connected
GitHub row offers Update token for an expired or revoked
credential without switching on a connection the person switched off. Existing OAuth and
custom-server connections keep their own sign-in flows; tool
annotations and the assistant's existing approval gate still govern writes.
Disconnect clears the in-memory OAuth session even if the keychain is unavailable, but keeps
the server entry until OAuth and bearer-token deletion succeed; an uncleared token must not follow a
reused server name to a different address.

A server that is not listed can be added by its address. A plugin can still bring its own.

### Helpers, the web and research (built; tried with a stand-in model, not yet a real one)

**Reads run together.** When one reply of the model asks for several tools that only read (notes,
search, a connected service's read tools, the web, helpers), they run at the same time and the
results go back in the order they were asked for. Anything that changes something, shows
something in the window or asks the person keeps its own turn, in order. A "too many requests"
answer from the provider is waited out and tried again, up to seven times; a provider that
cannot be reached or fails is given up on after three, as before.

**The web.** `web_search` (a query; titles, links, short extracts) and `web_read` (a link; the
page as text) are offered to the assistant and to helpers. The app asks the Lokus server
(`POST /v1/web/search`, `POST /v1/web/read`, with the account's sign-in); the server asks the
search service (Context.dev: `POST /web/search` and `POST /web/scrape`) with its own key and
hands back the result. The key is the server's `CONTEXT_DEV_API_KEY` and never reaches the app.
The server counts searches and page reads per account per day (`web_use`) and refuses past
`LOKUS_WEB_DAILY` (300 when unset). With no key the server says web search is not set up. Not
signed in, over the ceiling, the server or the service down: the tool answers with one line
saying which, and the assistant carries on with the workspace.

**Helpers.** Four tools, offered in a conversation that has a workspace:

- `delegate` starts one or more helpers. Each task must say `goal`, `context`, `look_in` and
  `return` (and a `name` the person sees); a task missing one, or saying one word, is refused
  before anything runs. All tasks of a call run together, four at a time; the call returns when
  all have ended, with each helper's id and answer (cut at about 6,000 characters).
- `helper_send` sends a helper a further message. It carries on from its saved conversation,
  so nothing is read again.
- `helper_read` returns a helper's full work, every step and result, 12,000 characters a part.
- `helper_stop` stops a working helper and returns what it has so far.

A helper is the same loop (`chat::send`) started from its brief and the workspace briefing
instead of the conversation. It is offered only tools that read: no editing, moving, creating,
recording, remembering, nothing shown in the window, no question to the person, no iMessage,
and no helper tools, so a helper cannot start helpers. A change it tries is refused in words it
can pass on. It may ask the model 40 times in a normal chat and 300 in research. Ids are `h1`,
`h2`, … in the order started, never reused within a conversation. Each helper's whole
conversation, brief, state and answer are one file, `.lokus/chats/<chat>.helpers/<id>.json`,
written after every step, so the four tools and the rows in the chat work after a restart, and
deleting the conversation deletes them. A helper that fails or is stopped comes back as one
line saying so; the others' answers are kept. Nothing is run again by itself.

The standing instructions say when to delegate (many notes or several independent sources),
when not to (one note, a small question, dependent steps), how many (none, 2 to 4, waves of 4
in research), to split by boundary, to follow up with `helper_send` instead of starting again,
to treat answers as leads and open the cited source, and that every change is the assistant's.

**Research.** A message starting `/research`, or the assistant calling `research_stage`, makes
the reply a research run: no limit on steps for the assistant, 300 per helper, and helpers may
be given a findings note. The stages are plan (`research/<topic>/plan.md`), gather (helpers,
four at a time, each writing only its own `research/<topic>/<part>.md` with `write_findings`,
the source of every claim beside it), check (a helper given only the draft report and the
findings lists what the sources do not support), report (`research/<topic>/report.md`) and
changes (the assistant alone edits notes and records tasks, with the usual approvals). The
order is the assistant's instructions, not a second engine; `research_stage` only tells the
window where it is.

**Stop.** The chat's Stop ends the assistant and, with it, every helper it started, whatever
ended the run. A helper stops between two steps or in the middle of waiting for the model, and
keeps what it had. Findings notes already written stay.

**What the person sees.** The helpers of one `delegate` are one block: a row each with the
name, the state in words (Waiting, Working, Done, Stopped, Failed with the reason), what it is
doing now, the time, and a stop button while it works; "Stop all" on the block. A row is a
button that opens the brief, the steps, the findings note and the answer, read from the
helper's file. A helper asked again is the same row, working, marked "asked again". Once all
have ended the block folds to one line. A research run is one card with the five stages, each
finished one linking its note, the helper rows inside Gather and the changes listed under
Changes. Words typed while the assistant works are handed to it with its next step.

**Not built:** connectors filling customer pages on their own (today the assistant can read a
connected service when asked, and only a team's own backend pushes facts); an identity for
Lokus that services can look up (a client metadata document at a web address), which the newer
sign-in rules prefer over registering on the fly; choosing which of a connector's tools are
allowed; and installing connector bundles (a server plus instructions) from a shared catalog.

## 9. UI and design tokens (building)

Tokens are set before screens are built, and every component reads them.

- **Type:** Inter for UI; 16px body at 1.5; 40px page title; editor font switchable between sans,
  serif and mono.
- **Layout:** 720px reading column; sidebar 248px; 28px rows on desktop, 44px on mobile; cover
  240px with a 72px icon overlapping its bottom edge.
- **Surfaces:** slightly warm neutrals, 1px low-contrast borders, layered soft shadows on
  popovers. Radii 4, 6, 8, 12.
- **Colour:** one accent, used only for primary buttons, links, focus and selection.
- **Motion:** 80ms hovers, 140ms menus, 220ms dialogs. Typing and the caret are never animated.
  Honour reduced-motion.
- **Patterns:** chrome that appears on hover; a slash menu showing the markdown shortcut; share
  as a popover; search with a preview pane; settings as a full page.

Most of the reference numbers were estimated from screenshots, so they are a starting point to
tune by eye in the real app.

## 10. Security

Basic and unbloated for now: TLS, Supabase login tokens, workspace roles enforced on the server,
provider encryption at rest. No end-to-end encryption; the server can read content, which is what
later allows web access, share links and server-side search. Advanced security is added when it
is needed.

## 11. Milestones

| # | Slice | Done when | Status |
|---|---|---|---|
| M0 | Skeleton, rules, checks, CI | The empty app builds and the checks pass | built |
| M1 | Single-player editor, file tree, tabs, quick switcher, login, analytics | A real vault opens and saves byte-identical | built (login and analytics not yet tried against the real services) |
| M2 | Search, backlinks, graph, slash menu, embeds | Usable as a daily driver | built |
| M3 | Relay, teams, invites, roles, live cursors, offline merge | Two devices editing one note converge | built; checked with real sign-ins on several devices against a local relay; the hosted relay is live and checked with one signed-in device |
| M4 | iOS and Android | Builds in TestFlight and the Play internal track | skipped for now by the owner. Already in place for later: a phone entry point, a layout that works at phone width, touch-size targets |
| M5 | Databases and kanban | Query engine with new UI | built: table and board views over a folder's note properties |

| M6 | Plugins | A sandboxed plugin adds a command, a view and a setting, and cannot do what it was not granted | built |
| M7 | Assistant: bring your own key, vault tools, MCP tool servers | A question about the vault is answered from the notes, and an edit waits for a yes | built; checked against a stand-in provider only, never a real one |

## 12. Risks

1. **Mobile keyboard in Tauri.** Open bugs push the webview off screen on iOS and behave
   inconsistently on Android. Prototype during M1, not M4.
2. **Deletes and renames across devices.** Where Relay had most of its bugs.
3. **Three-way merge on large notes** can stall the UI; it runs in Rust, off the UI thread.

## 13. Cut from the rewrite

Gmail, MathGraph, the terminal panel, the old templates engine, the old plugin system,
end-to-end encrypted team sync, and the manifest-based personal sync. Existing users of the old
sync get a sunset notice; their notes are plain files and are unaffected.
