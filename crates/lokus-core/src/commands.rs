//! @part-of core.commands
//! Every core feature is a named command: JSON in, JSON out.
//!
//! The desktop app, the `lokus` CLI, plugins and AI tools all call
//! [`run`]. Adding a feature means adding one entry to [`COMMANDS`] and one
//! arm to [`run`].

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use std::path::Path;

use crate::error::{CoreError, Result};
use crate::history;
use crate::plugins;
use crate::vault::Eol;
use crate::Core;

/// Who may call a command besides the app itself. Plugins and AI tools are
/// held to this; the app, the CLI and the dev channel are not.
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    /// Reads notes or the index.
    Read,
    /// Changes files in the vault.
    Write,
    /// Only the app itself.
    Private,
}

#[derive(Debug, Serialize, Clone, Copy)]
pub struct CommandSpec {
    pub name: &'static str,
    pub summary: &'static str,
    /// Human-readable argument shape, shown by `lokus commands.list`.
    pub args: &'static str,
    pub access: Access,
}

const fn spec(
    name: &'static str,
    summary: &'static str,
    args: &'static str,
    access: Access,
) -> CommandSpec {
    CommandSpec {
        name,
        summary,
        args,
        access,
    }
}

use Access::{Private, Read, Write};

pub const COMMANDS: &[CommandSpec] = &[
    spec("commands.list", "List every core command", "", Private),
    spec("vault.info", "Name and root of the open vault", "", Read),
    spec("vault.tree", "Folders and files as a tree", "", Read),
    spec("vault.notes", "Flat list of note paths", "", Read),
    spec(
        "vault.fidelity",
        "Check that an unchanged save is byte-identical for every note",
        "",
        Private,
    ),
    spec("note.read", "Read a note", "path", Read),
    spec(
        "note.write",
        "Save a note atomically",
        "path, text, eol?=lf|crlf|mixed, expected_hash?",
        Write,
    ),
    spec(
        "note.create",
        "Create a note; fails if it exists",
        "path, text?",
        Write,
    ),
    spec(
        "note.rename",
        "Rename or move a note or folder",
        "from, to, only?=mark",
        Write,
    ),
    spec(
        "note.mark",
        "What tells a file or folder from another that later takes its name",
        "path",
        Read,
    ),
    spec(
        "note.delete",
        "Move a note or folder to the vault trash",
        "path",
        Write,
    ),
    spec(
        "index.refresh",
        "Bring the search and link index in line with the files",
        "",
        Private,
    ),
    spec(
        "search.query",
        "Full-text search; every word must match",
        "q, limit?=30",
        Read,
    ),
    spec(
        "links.backlinks",
        "Notes that link to this note, with the linking line",
        "path",
        Read,
    ),
    spec(
        "links.outgoing",
        "Existing notes this note links to",
        "path",
        Read,
    ),
    spec(
        "graph.data",
        "Every note and the links between them",
        "",
        Read,
    ),
    spec(
        "props.rows",
        "Notes in a folder with their properties, as database rows",
        "folder? deep?",
        Read,
    ),
    spec(
        "props.set",
        "Set one property of a note; null removes it",
        "path, key, value",
        Write,
    ),
    spec("tags.list", "Tags and how many notes use each", "", Read),
    spec("folder.create", "Create a folder", "path", Write),
    spec(
        "file.write",
        "Save a file that is not a note (an image, a PDF, a CSV), from base64 or from text; fails if it exists",
        "path, base64?, text?",
        Write,
    ),
    spec(
        "customers.record",
        "File one fact about a customer: details to set, something that happened, or a person there",
        "fact",
        Write,
    ),
    spec(
        "file.read",
        "A file that is not a note, whole: its base64, size and kind",
        "path",
        Read,
    ),
    spec(
        "file.text",
        "The words in a file (a CSV, a PDF, a text file), in parts",
        "path, from_line?=1, max_chars?=32000",
        Read,
    ),
    spec(
        "file.pdf",
        "Write a PDF from text with # headings, - lists and | tables; fails if it exists",
        "path, title?, text",
        Write,
    ),
    spec(
        "history.list",
        "Earlier versions of a note, newest first",
        "path",
        Read,
    ),
    spec(
        "history.read",
        "The text of one earlier version",
        "path, at",
        Read,
    ),
    spec(
        "history.restore",
        "Make an earlier version the note's text again",
        "path, at",
        Write,
    ),
    spec(
        "vault.seed",
        "Add a few example notes; existing notes are left alone",
        "",
        Write,
    ),
    spec("trash.list", "Files in the trash, newest first", "", Read),
    spec(
        "trash.restore",
        "Put a trashed file back; returns where it went",
        "id",
        Write,
    ),
    spec(
        "plugins.list",
        "Installed plugins with their manifests",
        "",
        Private,
    ),
    spec(
        "plugins.install",
        "Copy a plugin folder into the vault; it starts disabled",
        "from",
        Private,
    ),
    spec(
        "plugins.remove",
        "Delete an installed plugin and its data",
        "id",
        Private,
    ),
    spec(
        "plugins.enable",
        "Turn a plugin on or off",
        "id, enabled",
        Private,
    ),
    spec(
        "tasks.list",
        "Every task, in the order its card stands in",
        "",
        Read,
    ),
    spec(
        "tasks.record",
        "Add a task, or update one by its number or title",
        "task",
        Write,
    ),
    spec("chats.list", "Conversations with the assistant kept on this device", "", Private),
    spec("chats.save", "Keep a conversation with the assistant", "id, title, updated, body, seen", Private),
    spec("chats.load", "One kept conversation", "id", Private),
    spec("chats.delete", "Forget a kept conversation", "id", Private),
    spec("logs.search", "Find log lines sent by the team's own systems, newest first", "query?, level?, stream?, about?, hours?=24, limit?=40", Private),
    spec("noticed.list", "What the assistant noticed on its own, newest first", "", Private),
    spec("noticed.report", "Keep something the assistant noticed", "key, item", Private),
    spec("noticed.resolve", "Mark something noticed as done or dismissed; learn=true writes the choice into Assistant.md", "id, state, learn?", Private),
    spec("noticed.remove", "Forget something noticed", "id", Private),
    spec("noticed.edit", "Change the words of something noticed that still waits", "id, title?, summary?, recommend?, action?, urgency?, metric?", Private),
    spec("noticed.want", "Say what the assistant should notice from now on; empty text goes back to everything", "text", Private),
    spec("skills.list", "The skills the assistant can be asked to follow: name, when to use it, and whether it is the workspace's or personal", "", Private),
    spec("skills.read", "One skill with its steps", "name, place?=workspace|personal", Private),
    spec("skills.save", "Write a skill, new or changed", "name, when, text, place?=workspace|personal", Private),
    spec("skills.remove", "Delete a skill", "name, place?=workspace|personal", Private),
    spec("plugins.data.get", "A plugin's stored data", "id", Private),
    spec(
        "plugins.data.set",
        "Replace a plugin's stored data",
        "id, value",
        Private,
    ),
];

/// The spec of a core command, if there is one by that name.
pub fn find(name: &str) -> Option<&'static CommandSpec> {
    COMMANDS.iter().find(|c| c.name == name)
}

#[derive(Deserialize)]
struct PathArgs {
    path: String,
}

#[derive(Deserialize)]
struct WriteArgs {
    path: String,
    text: String,
    #[serde(default)]
    eol: Eol,
    expected_hash: Option<String>,
}

#[derive(Deserialize)]
struct CreateArgs {
    path: String,
    #[serde(default)]
    text: String,
}

#[derive(Deserialize)]
struct RenameArgs {
    from: String,
    to: String,
    only: Option<String>,
}

#[derive(Deserialize)]
struct SearchArgs {
    q: String,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct RowsArgs {
    #[serde(default)]
    folder: String,
    /// Include notes in subfolders.
    #[serde(default)]
    deep: bool,
}

#[derive(Deserialize)]
struct SetArgs {
    path: String,
    key: String,
    #[serde(default)]
    value: Value,
}

pub fn run(core: &Core, name: &str, args: Value) -> Result<Value> {
    let result = dispatch(core, name, args);
    // The index follows every change to the files.
    if result.is_ok() && find(name).is_some_and(|c| c.access == Write) {
        core.index()?.refresh()?;
    }
    result
}

fn dispatch(core: &Core, name: &str, args: Value) -> Result<Value> {
    let vault = &core.vault;
    match name {
        "index.refresh" => out(core.index()?.refresh()?),
        "search.query" => {
            let a: SearchArgs = parse(name, args)?;
            out(core.index()?.search(&a.q, a.limit.unwrap_or(30))?)
        }
        "links.backlinks" => {
            let a: PathArgs = parse(name, args)?;
            out(core.index()?.backlinks(&a.path)?)
        }
        "links.outgoing" => {
            let a: PathArgs = parse(name, args)?;
            out(core.index()?.outgoing(&a.path)?)
        }
        "graph.data" => out(core.index()?.graph()?),
        "props.rows" => {
            let a: RowsArgs = parse(name, args)?;
            out(core.index()?.rows_under(&a.folder, a.deep)?)
        }
        "props.set" => {
            let a: SetArgs = parse(name, args)?;
            let note = vault.read(&a.path)?;
            let changed = crate::frontmatter::set(&note.text, &a.key, &a.value);
            if changed == note.text {
                return Ok(json!({ "path": a.path, "hash": note.hash }));
            }
            // The text keeps its own line endings, so it is written back as it is.
            out(vault.write(&a.path, &changed, Eol::Lf, Some(&note.hash))?)
        }
        "tags.list" => out(core
            .index()?
            .tags()?
            .into_iter()
            .map(|(tag, notes)| json!({ "tag": tag, "notes": notes }))
            .collect::<Vec<_>>()),
        "commands.list" => out(COMMANDS),
        "vault.info" => Ok(json!({ "name": vault.name(), "root": vault.root() })),
        "vault.tree" => out(vault.tree()?),
        "vault.notes" => out(vault.notes()?),
        "vault.fidelity" => out(vault.fidelity()?),
        "note.read" => {
            let a: PathArgs = parse(name, args)?;
            out(vault.read(&a.path)?)
        }
        "note.write" => {
            let a: WriteArgs = parse(name, args)?;
            out(vault.write(&a.path, &a.text, a.eol, a.expected_hash.as_deref())?)
        }
        "note.create" => {
            let a: CreateArgs = parse(name, args)?;
            out(vault.create(&a.path, &a.text)?)
        }
        "note.rename" => {
            let a: RenameArgs = parse(name, args)?;
            // With `only`, nothing moves unless `from` is still the thing that had that mark.
            if let Some(mark) = &a.only {
                vault.still(&a.from, mark)?;
            }
            vault.rename(&a.from, &a.to)?;
            // The mark it has in its new place is what an undo of this move is given. None
            // when it cannot be told from another: the move stands and no undo is offered.
            Ok(json!({ "path": a.to, "mark": vault.mark(&a.to).ok() }))
        }
        "note.mark" => {
            let a: PathArgs = parse(name, args)?;
            Ok(json!({ "mark": vault.mark(&a.path)? }))
        }
        "note.delete" => {
            let a: PathArgs = parse(name, args)?;
            Ok(json!({ "trashed_to": vault.delete(&a.path)? }))
        }
        "folder.create" => {
            let a: PathArgs = parse(name, args)?;
            vault.create_folder(&a.path)?;
            Ok(json!({ "path": a.path }))
        }
        "file.write" => {
            use base64::Engine as _;
            let a: FileArgs = parse(name, args)?;
            let bad = |message: &str| CoreError::BadArgs {
                command: name.to_string(),
                message: message.to_string(),
            };
            if a.base64.len() > MAX_FILE_BASE64 {
                return Err(bad("files are limited to 25 MB"));
            }
            if crate::vault::is_note(Path::new(&a.path)) {
                return Err(bad("use note.create for notes"));
            }
            let bytes = match (&a.text, a.base64.is_empty()) {
                (Some(text), true) => text.clone().into_bytes(),
                _ => base64::engine::general_purpose::STANDARD
                    .decode(a.base64.as_bytes())
                    .map_err(|_| bad("base64 is not valid"))?,
            };
            if bytes.is_empty() {
                return Err(bad("give base64 or text"));
            }
            if vault.resolve(&a.path)?.exists() {
                return Err(CoreError::AlreadyExists(a.path));
            }
            vault.write_file(&a.path, &bytes)?;
            Ok(json!({ "path": a.path, "size": bytes.len() }))
        }
        "customers.record" => {
            let a: FactArgs = parse(name, args)?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            out(crate::ingest::apply(vault, &a.fact, now)?)
        }
        "file.read" => {
            let a: PathArgs = parse(name, args)?;
            crate::files::read(vault, &a.path)
        }
        "file.text" => {
            let a: FileTextArgs = parse(name, args)?;
            crate::files::text(
                vault,
                &a.path,
                a.from_line.unwrap_or(1),
                a.max_chars.unwrap_or(32_000).clamp(200, 200_000),
            )
        }
        "file.pdf" => {
            let a: FilePdfArgs = parse(name, args)?;
            let title = a.title.unwrap_or_else(|| {
                Path::new(&a.path)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default()
            });
            crate::files::write_pdf(vault, &a.path, &title, &a.text)
        }
        "history.list" => {
            let a: PathArgs = parse(name, args)?;
            out(history::list(vault, &a.path)?)
        }
        "history.read" => {
            let a: VersionArgs = parse(name, args)?;
            let bytes = history::read(vault, &a.path, a.at)?;
            Ok(json!({ "path": a.path, "at": a.at, "text": String::from_utf8_lossy(&bytes) }))
        }
        "history.restore" => {
            let a: VersionArgs = parse(name, args)?;
            history::restore(vault, &a.path, a.at)?;
            Ok(json!({ "path": a.path }))
        }
        "vault.seed" => out(crate::starter::seed(vault)?),
        "trash.list" => out(vault.trash()?),
        "trash.restore" => {
            let a: IdArgs = parse(name, args)?;
            Ok(json!({ "path": vault.restore(&a.id)? }))
        }
        "plugins.list" => out(plugins::list(vault)?),
        "plugins.install" => {
            let a: InstallArgs = parse(name, args)?;
            out(plugins::install(vault, Path::new(&a.from))?)
        }
        "plugins.remove" => {
            let a: IdArgs = parse(name, args)?;
            plugins::remove(vault, &a.id)?;
            Ok(json!({ "id": a.id }))
        }
        "plugins.enable" => {
            let a: EnableArgs = parse(name, args)?;
            plugins::set_enabled(vault, &a.id, a.enabled)?;
            Ok(json!({ "id": a.id, "enabled": a.enabled }))
        }
        "tasks.list" => out(crate::tasks::list(
            core.index()?.rows_under(crate::tasks::TASKS, false)?,
        )),
        "tasks.record" => {
            let a: TaskArgs = parse(name, args)?;
            // A dropped card says which card it was dropped above; where that is, is worked out here.
            if a.task.get("before").is_some() {
                let (number, places) = crate::tasks::place(vault, &a.task)?;
                let path = places[0].0.clone();
                let places: Vec<Value> = places
                    .into_iter()
                    .map(|(path, position)| json!({ "path": path, "position": position }))
                    .collect();
                return Ok(json!({ "path": path, "number": number, "places": places }));
            }
            let (path, number) = crate::tasks::record(vault, &a.task)?;
            Ok(json!({ "path": path, "number": number }))
        }
        "logs.search" => {
            let a: LogArgs = parse(name, args)?;
            let want = crate::things::Wanted {
                query: &a.query,
                level: &a.level,
                stream: &a.stream,
                about: &a.about,
                hours: a.hours.unwrap_or(24),
                limit: a.limit.unwrap_or(40).min(200),
            };
            crate::things::search(vault, &want, now_secs())
        }
        "noticed.list" => Ok(json!(crate::noticed::list(vault)?)),
        "noticed.report" => {
            let a: NoticedArgs = parse(name, args)?;
            Ok(json!(crate::noticed::report(
                vault,
                &a.key,
                a.item,
                now_secs()
            )?))
        }
        "noticed.resolve" => {
            let a: ResolveArgs = parse(name, args)?;
            let today = crate::ingest::iso(now_secs());
            Ok(
                json!({ "learned": crate::noticed::resolve(vault, &a.id, &a.state, a.learn, &today[..10])? }),
            )
        }
        "noticed.remove" => {
            let a: IdArgs = parse(name, args)?;
            crate::noticed::remove(vault, &a.id)?;
            Ok(Value::Null)
        }
        "noticed.edit" => {
            let id = args["id"].as_str().unwrap_or_default().to_string();
            crate::noticed::edit(vault, &id, &args)?;
            Ok(Value::Null)
        }
        "noticed.want" => {
            crate::noticed::want(vault, args["text"].as_str().unwrap_or_default())?;
            Ok(Value::Null)
        }
        "skills.list" => Ok(json!(crate::skills::list(vault))),
        "skills.read" => crate::skills::read(
            vault,
            args["name"].as_str().unwrap_or_default(),
            args["place"].as_str(),
        ),
        "skills.save" => {
            let text = |key: &str| args[key].as_str().unwrap_or_default();
            crate::skills::save(
                vault,
                text("name"),
                text("when"),
                text("text"),
                args["place"].as_str().unwrap_or(crate::skills::WORKSPACE),
            )?;
            Ok(Value::Null)
        }
        "skills.remove" => {
            crate::skills::remove(
                vault,
                args["name"].as_str().unwrap_or_default(),
                args["place"].as_str().unwrap_or(crate::skills::WORKSPACE),
            )?;
            Ok(Value::Null)
        }
        "chats.list" => out(crate::chats::list(vault)?),
        "chats.save" => {
            let a: ChatArgs = parse(name, args)?;
            crate::chats::save(vault, &a.id, &a.title, a.updated, &a.body, a.seen)?;
            Ok(Value::Null)
        }
        "chats.load" => {
            let a: IdArgs = parse(name, args)?;
            crate::chats::load(vault, &a.id)
        }
        "chats.delete" => {
            let a: IdArgs = parse(name, args)?;
            crate::chats::delete(vault, &a.id)?;
            Ok(Value::Null)
        }
        "plugins.data.get" => {
            let a: IdArgs = parse(name, args)?;
            plugins::data(vault, &a.id)
        }
        "plugins.data.set" => {
            let a: DataArgs = parse(name, args)?;
            plugins::set_data(vault, &a.id, &a.value)?;
            Ok(Value::Null)
        }
        other => Err(CoreError::UnknownCommand(other.to_string())),
    }
}

/// 25 MB of bytes, as base64 text.
const MAX_FILE_BASE64: usize = 25 * 1024 * 1024 / 3 * 4 + 4;

#[derive(Deserialize)]
struct FileArgs {
    path: String,
    #[serde(default)]
    base64: String,
    text: Option<String>,
}

#[derive(Deserialize)]
struct FactArgs {
    fact: Value,
}

#[derive(Deserialize)]
struct FileTextArgs {
    path: String,
    from_line: Option<usize>,
    max_chars: Option<usize>,
}

#[derive(Deserialize)]
struct FilePdfArgs {
    path: String,
    title: Option<String>,
    text: String,
}

#[derive(Deserialize)]
struct VersionArgs {
    path: String,
    at: u64,
}

#[derive(Deserialize)]
struct IdArgs {
    id: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct LogArgs {
    query: String,
    level: String,
    stream: String,
    about: String,
    hours: Option<i64>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct NoticedArgs {
    key: String,
    item: Value,
}

#[derive(Deserialize)]
struct ResolveArgs {
    id: String,
    state: String,
    #[serde(default)]
    learn: bool,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Deserialize)]
struct InstallArgs {
    from: String,
}

#[derive(Deserialize)]
struct EnableArgs {
    id: String,
    #[serde(default = "yes")]
    enabled: bool,
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
struct DataArgs {
    id: String,
    #[serde(default)]
    value: Value,
}

#[derive(Deserialize)]
struct TaskArgs {
    task: Value,
}

#[derive(Deserialize)]
struct ChatArgs {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    updated: i64,
    #[serde(default)]
    body: Value,
    #[serde(default)]
    seen: Option<i64>,
}

fn parse<T: DeserializeOwned>(command: &str, args: Value) -> Result<T> {
    let args = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(args).map_err(|e| CoreError::BadArgs {
        command: command.to_string(),
        message: e.to_string(),
    })
}

fn out<T: Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(|e| CoreError::Io(std::io::Error::other(e)))
}
