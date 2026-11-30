//! @part-of core
//! Tasks: the team's work, one note each.
//!
//! A task is a note marked `type: task` in the tasks folder. Its file name is its title; its
//! properties say where it stands (`status`), how much it matters (`priority`), whose it is
//! (`assignee`), which customer it is for (`customer`), when it is due and how it is labelled.
//! Each gets a short number (`T-12`) so people and the assistant can name it. Recording the same
//! task again updates it, so a sender (a person, the assistant, a team's own systems) may repeat.

use serde_json::{json, Value};

use crate::error::{CoreError, Result};
use crate::frontmatter;
use crate::vault::{Eol, Vault};

pub const TASKS: &str = "tasks";

/// Where a task can stand, in the order a board shows them. A team may use other words; these
/// are what a new task starts from and what "done" means.
pub const STATUSES: [&str; 5] = ["backlog", "todo", "doing", "review", "done"];
pub const PRIORITIES: [&str; 4] = ["urgent", "high", "medium", "low"];

fn bad(message: impl Into<String>) -> CoreError {
    CoreError::BadArgs {
        command: "tasks.record".into(),
        message: message.into(),
    }
}

fn line(value: &Value, key: &str, most: usize) -> Result<Option<String>> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let text = s.split_whitespace().collect::<Vec<_>>().join(" ");
            if text.chars().count() > most {
                return Err(bad(format!("{key} is too long")));
            }
            Ok(Some(text).filter(|t| !t.is_empty()))
        }
        Some(_) => Err(bad(format!("{key} must be text"))),
    }
}

/// A title as a file name: no path separators, no control characters, not hidden, no dot at the end.
fn file_name(title: &str) -> Result<String> {
    let cleaned: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '#' | '^' | '[' | ']' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let mut cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", ".");
    }
    let cleaned = cleaned
        .trim_start_matches(['.', '-'])
        .trim_end_matches('.')
        .trim()
        .to_string();
    if cleaned.is_empty() || cleaned.chars().count() > 120 {
        return Err(bad("a task needs a title of 1 to 120 characters"));
    }
    Ok(cleaned)
}

struct Found {
    path: String,
    number: i64,
    title: String,
    /// The column it is in: its status in small letters, `todo` when it has none.
    column: String,
    /// Where its card sits in that column; lower is higher up.
    place: f64,
    placed: bool,
}

/// Where a card nobody has placed sits: by how pressing it is, then by its number. A placed card
/// keeps the number it was given, which is chosen among these, so placing one card never needs
/// the others written.
fn unplaced(priority: &str, number: i64) -> f64 {
    let weight = PRIORITIES
        .iter()
        .position(|p| *p == priority)
        .unwrap_or(PRIORITIES.len());
    (weight as i64 * 1_000_000 + number) as f64
}

fn word(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn stem(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.strip_suffix(".md").unwrap_or(name)
}

/// Where a task's card stands, read from its note's properties: its place, and whether someone
/// put it there by hand.
fn standing(props: &serde_json::Map<String, Value>) -> (f64, bool) {
    let position = props.get("position").and_then(Value::as_f64);
    let number = props.get("number").and_then(Value::as_i64).unwrap_or(0);
    let place =
        position.unwrap_or_else(|| unplaced(&word(props.get("priority")).to_lowercase(), number));
    (place, position.is_some())
}

/// The one order cards stand in, for the board and for a drop alike: by place, then by number,
/// then by path, so cards that share both still have one order everywhere.
fn in_order(a: (f64, i64, &str), b: (f64, i64, &str)) -> std::cmp::Ordering {
    a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.cmp(b.2))
}

/// The tasks among a folder's `rows`, in the order their cards stand in.
pub fn list(rows: Vec<crate::index::Row>) -> Vec<crate::index::Row> {
    let mut tasks: Vec<((f64, i64), crate::index::Row)> = rows
        .into_iter()
        .filter(|row| row.props.get("type").and_then(Value::as_str) == Some("task"))
        .map(|row| {
            let number = row.props.get("number").and_then(Value::as_i64).unwrap_or(0);
            ((standing(&row.props).0, number), row)
        })
        .collect();
    tasks.sort_by(|(a, x), (b, y)| in_order((a.0, a.1, &x.path), (b.0, b.1, &y.path)));
    tasks.into_iter().map(|(_, row)| row).collect()
}

/// Every task note directly in the tasks folder, whatever the letter case of its name: the
/// list shows a folder called "Tasks" too, and a card shown is a card that can be changed.
fn all(vault: &Vault) -> Result<Vec<Found>> {
    let mut found = Vec::new();
    for path in vault.notes()? {
        let Some((folder, rest)) = path.split_once('/') else {
            continue;
        };
        if !folder.eq_ignore_ascii_case(TASKS) || rest.contains('/') {
            continue;
        }
        let props = frontmatter::read(&vault.read(&path)?.text);
        if props.get("type").and_then(Value::as_str) != Some("task") {
            continue;
        }
        let number = props.get("number").and_then(Value::as_i64).unwrap_or(0);
        let status = word(props.get("status")).to_lowercase();
        let (place, placed) = standing(&props);
        found.push(Found {
            number,
            title: stem(&path).to_string(),
            column: if status.is_empty() {
                "todo".into()
            } else {
                status
            },
            place,
            placed,
            path,
        });
    }
    Ok(found)
}

/// `T-12`, `t12` or `12` as the number 12.
fn number_of(key: &str) -> Option<i64> {
    let digits: String = key.chars().filter(char::is_ascii_digit).collect();
    let rest: String = key.chars().filter(|c| !c.is_ascii_digit()).collect();
    if digits.is_empty() || !matches!(rest.to_lowercase().as_str(), "" | "t" | "t-" | "#") {
        return None;
    }
    digits.parse().ok()
}

/// The numbers that put a card between `rest[at - 1]` and `rest[at]` (`rest` is the column
/// without it, in order; `own` is where it would sit unplaced). Gives the card's number and the
/// other cards that must be renumbered, by their index in `rest`.
///
/// One number is the rule. Others are written only when the two cards around the gap share
/// one number (a note edited by hand, two devices placing at once): then the cards sharing it
/// on one side of the gap, whichever side has fewer, are spread into the room next to them.
/// When there is no such room (some thirty drops into the very same gap use it up), the
/// column is numbered afresh.
fn spread(own: f64, rest: &[f64], at: usize) -> (f64, Vec<(usize, f64)>) {
    let above = at.checked_sub(1).map(|i| rest[i]);
    let (a, b) = match (above, rest.get(at).copied()) {
        (None, None) => return (own, Vec::new()),
        (None, Some(below)) => return (below - 1.0, Vec::new()),
        (Some(above), None) => return (above + 1.0, Vec::new()),
        (Some(above), Some(below)) => (above, below),
    };
    let middle = (a + b) / 2.0;
    if a < middle && middle < b {
        return (middle, Vec::new());
    }
    let down = rest[at..].iter().take_while(|p| **p == b).count();
    let up = rest[..at].iter().rev().take_while(|p| **p == a).count();
    // The moved cards, nearest the gap first, and the numbers for the dropped card and them.
    let (moved, numbers): (Vec<usize>, Vec<f64>) = if down <= up {
        let step = rest
            .get(at + down)
            .map(|next| (next - a) / (down + 2) as f64);
        (
            (at..at + down).collect(),
            (1..=down + 1)
                .map(|i| a + step.unwrap_or(1.0) * i as f64)
                .collect(),
        )
    } else {
        let step = (at - up)
            .checked_sub(1)
            .map(|before| (b - rest[before]) / (up + 2) as f64);
        (
            (at - up..at).rev().collect(),
            (1..=up + 1)
                .map(|i| b - step.unwrap_or(1.0) * i as f64)
                .collect(),
        )
    };
    let mut now: Vec<(f64, bool)> = rest.iter().map(|p| (*p, false)).collect();
    for (i, n) in moved.iter().zip(&numbers[1..]) {
        now[*i] = (*n, true);
    }
    now.insert(at, (numbers[0], true));
    if now
        .windows(2)
        .all(|w| w[0].0 < w[1].0 || !(w[0].1 || w[1].1))
    {
        return (
            numbers[0],
            moved
                .into_iter()
                .zip(numbers[1..].iter().copied())
                .collect(),
        );
    }
    let fresh = |i: usize| (i + 1) as f64 * 1024.0;
    (
        fresh(at),
        (0..rest.len())
            .map(|i| (i, fresh(i + usize::from(i >= at))))
            .filter(|(i, n)| rest[*i] != *n)
            .collect(),
    )
}

/// Put a card where it was dropped: `task` names it by `path`, the card it was dropped above
/// by `before` (null for the end of the column), and the column by `status` when it changes
/// column. The numbers are worked out from the notes as they are now and written, the dropped
/// card's first. Gives back its number, and each path with the place it got, its own first.
pub fn place(vault: &Vault, task: &Value) -> Result<(i64, Vec<(String, f64)>)> {
    let path = task
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| bad("a dropped card is named by its path"))?;
    let before = match task.get("before") {
        None | Some(Value::Null) => None,
        Some(Value::String(before)) if before != path => Some(before.as_str()),
        Some(_) => return Err(bad("before is the path of another task, or null")),
    };
    let mut tasks = all(vault)?;
    tasks.sort_by(|a, b| in_order((a.place, a.number, &a.path), (b.place, b.number, &b.path)));
    let own = tasks
        .iter()
        .find(|t| t.path == path)
        .ok_or_else(|| CoreError::NotFound(path.to_string()))?;
    let column = line(task, "status", 30)?
        .map(|s| s.to_lowercase())
        .unwrap_or_else(|| own.column.clone());
    let rest: Vec<&Found> = tasks
        .iter()
        .filter(|t| t.column == column && t.path != path)
        .collect();
    let at = match before {
        None => rest.len(),
        Some(before) => rest
            .iter()
            .position(|t| t.path == before)
            .ok_or_else(|| bad("the card it was dropped above has moved; drop it again"))?,
    };
    let places: Vec<f64> = rest.iter().map(|t| t.place).collect();
    let unplaced_own = if own.placed {
        let note = frontmatter::read(&vault.read(path)?.text);
        unplaced(&word(note.get("priority")).to_lowercase(), own.number)
    } else {
        own.place
    };
    let (position, others) = spread(unplaced_own, &places, at);
    let mut dropped = task.clone();
    if let Some(fields) = dropped.as_object_mut() {
        fields.remove("before");
        fields.insert("position".into(), json!(position));
    }
    let (path, number) = record(vault, &dropped)?;
    let mut written = vec![(path, position)];
    for (i, position) in others {
        record(
            vault,
            &json!({ "path": rest[i].path, "position": position }),
        )?;
        written.push((rest[i].path.clone(), position));
    }
    Ok((number, written))
}

/// Add or update one task. Gives back its path and its number.
///
/// `task` may carry: `key` (an existing task's number, to update exactly that one), `title`,
/// `status`, `priority`, `assignee`, `customer`, `due` (YYYY-MM-DD), `labels` (a list of words),
/// `position` (a number: where its card was dropped in its column),
/// `link` and `text` (what the task is about, used when the note is first made). Without `key`,
/// a task with the same title is updated rather than made twice.
pub fn record(vault: &Vault, task: &Value) -> Result<(String, i64)> {
    if !task.is_object() {
        return Err(bad("a task is a list of details"));
    }
    let title = line(task, "title", 200)?;
    if task.get("status").and_then(Value::as_str).is_some_and(|s| {
        s.chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    }) {
        return Err(bad("status must fit on one line"));
    }
    let status = line(task, "status", 30)?.map(|s| s.to_lowercase());
    let priority = line(task, "priority", 20)?.map(|s| s.to_lowercase());
    if let Some(p) = &priority {
        if !PRIORITIES.contains(&p.as_str()) {
            return Err(bad("priority is urgent, high, medium or low"));
        }
    }
    let due = line(task, "due", 10)?;
    if let Some(d) = &due {
        let ok = d.len() == 10
            && d.chars().enumerate().all(|(i, c)| {
                if i == 4 || i == 7 {
                    c == '-'
                } else {
                    c.is_ascii_digit()
                }
            });
        if !ok {
            return Err(bad("due is a date like 2026-12-01"));
        }
    }
    let labels: Option<Vec<String>> = match task.get("labels") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) if items.len() <= 12 => Some(
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|l| l.trim().to_lowercase())
                .filter(|l| {
                    !l.is_empty()
                        && l.chars().count() <= 30
                        && l.chars()
                            .all(|c| c.is_alphanumeric() || c == '-' || c == ' ')
                })
                .collect(),
        ),
        Some(_) => return Err(bad("labels is a short list of words")),
    };
    let link =
        line(task, "link", 500)?.filter(|l| l.starts_with("https://") || l.starts_with("http://"));
    let text = task
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.len() > 32 * 1024 {
        return Err(bad("the text is too long"));
    }

    let existing = all(vault)?;
    let wanted = if let Some(path) = task.get("path").and_then(Value::as_str) {
        Some(
            existing
                .iter()
                .find(|t| t.path == path)
                .ok_or_else(|| CoreError::NotFound(path.to_string()))?,
        )
    } else {
        match line(task, "key", 20)? {
            Some(key) => {
                let number =
                    number_of(&key).ok_or_else(|| bad("key is a task's number, like T-12"))?;
                Some(
                    existing
                        .iter()
                        .find(|t| t.number == number)
                        .ok_or_else(|| CoreError::NotFound(format!("task T-{number}")))?,
                )
            }
            None => title.as_ref().and_then(|title| {
                let name = file_name(title).ok()?;
                existing
                    .iter()
                    .find(|t| t.title.eq_ignore_ascii_case(&name))
            }),
        }
    };

    let mut props: Vec<(&str, Value)> = Vec::new();
    let mut set = |key: &'static str, value: Option<String>| {
        if task.get(key).is_some() {
            props.push((key, value.map_or(Value::Null, |v| json!(v))));
        }
    };
    set("status", status.clone());
    set("priority", priority);
    set("assignee", line(task, "assignee", 80)?);
    set("customer", line(task, "customer", 120)?);
    set("due", due);
    set("link", link);
    if let Some(labels) = labels {
        props.push(("labels", json!(labels)));
    }
    // Where the card sits in its column once someone has dragged it there; lower is higher up.
    match task.get("position") {
        None => {}
        Some(Value::Null) => props.push(("position", Value::Null)),
        Some(Value::Number(at)) if at.as_f64().is_some_and(f64::is_finite) => {
            props.push(("position", json!(at)));
        }
        Some(_) => return Err(bad("position is a number")),
    }

    match wanted {
        Some(found) => {
            let note = vault.read(&found.path)?;
            let had = frontmatter::read(&note.text);
            if let Some(expected) = task.get("expected").and_then(Value::as_object) {
                for (key, value) in expected {
                    let current = had.get(key).unwrap_or(&Value::Null);
                    if current != value && !(current.is_null() && value == "") {
                        return Err(bad(format!(
                            "{key} changed elsewhere; reload the task before editing it"
                        )));
                    }
                }
            }
            let mut changed = note.text.clone();
            for (key, value) in &props {
                if had.get(*key).unwrap_or(&Value::Null) != value {
                    changed = frontmatter::set(&changed, key, value);
                }
            }
            if changed != note.text {
                vault.write(&found.path, &changed, Eol::Lf, Some(&note.hash))?;
            }
            Ok((found.path.clone(), found.number))
        }
        None => {
            let title = title.ok_or_else(|| bad("a new task needs a title"))?;
            let name = file_name(&title)?;
            let number = existing.iter().map(|t| t.number).max().unwrap_or(0) + 1;
            let path = format!("{TASKS}/{name}.md");
            let mut head = String::new();
            head = frontmatter::set(&head, "type", &json!("task"));
            head = frontmatter::set(&head, "number", &json!(number));
            if status.is_none() {
                head = frontmatter::set(&head, "status", &json!("todo"));
            }
            for (key, value) in &props {
                head = frontmatter::set(&head, key, value);
            }
            let body = if text.is_empty() {
                String::new()
            } else {
                format!("\n{text}\n")
            };
            vault.create(&path, &format!("{}\n{body}", head.trim_end()))?;
            Ok((path, number))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        (dir, vault)
    }

    fn props(vault: &Vault, path: &str) -> serde_json::Map<String, Value> {
        frontmatter::read(&vault.read(path).unwrap().text)
    }

    #[test]
    fn inline_edits_clear_fields_merge_latest_body_and_reject_stale_values() {
        let (_dir, v) = vault();
        let (path, _) = record(&v, &json!({"title":"Inline", "assignee":"Alice", "priority":"high", "due":"2026-12-01", "text":"Original body"})).unwrap();
        let note = v.read(&path).unwrap();
        let changed = note.text.replace("Original body", "Body changed elsewhere");
        v.write(&path, &changed, Eol::Lf, Some(&note.hash)).unwrap();
        record(
            &v,
            &json!({"path":path, "assignee":null, "expected":{"assignee":"Alice"}}),
        )
        .unwrap();
        let cleared = v.read(&path).unwrap();
        assert!(cleared.text.contains("Body changed elsewhere"));
        assert!(!props(&v, &path).contains_key("assignee"));
        assert_eq!(props(&v, &path)["priority"], "high");
        assert!(record(
            &v,
            &json!({"path":path, "priority":"low", "expected":{"priority":"medium"}})
        )
        .is_err());
        assert_eq!(v.read(&path).unwrap().text, cleared.text);
        assert!(record(&v, &json!({"path":path, "priority":"invalid", "due":null})).is_err());
        assert_eq!(v.read(&path).unwrap().text, cleared.text);
        record(&v, &json!({"path":path, "priority":null, "due":null})).unwrap();
        assert!(!props(&v, &path).contains_key("priority"));
        assert!(!props(&v, &path).contains_key("due"));
        let saved = v.read(&path).unwrap();
        record(&v, &json!({"path":path, "priority":null, "due":null})).unwrap();
        assert_eq!(v.read(&path).unwrap().hash, saved.hash);
    }

    #[test]
    fn a_drop_writes_one_number_and_a_tie_moves_only_the_fewer_tied_cards() {
        // Room in the gap, or an end of the column: the dropped card's number alone.
        assert_eq!(spread(9.0, &[], 0), (9.0, vec![]));
        assert_eq!(spread(9.0, &[4.0, 6.0], 0), (3.0, vec![]));
        assert_eq!(spread(9.0, &[4.0, 6.0], 2), (7.0, vec![]));
        assert_eq!(spread(9.0, &[4.0, 6.0], 1), (5.0, vec![]));
        // Three cards share 5 and a neighbour sits a hair after them: dropped after the first,
        // the one tied card above moves (not the two below), and the close neighbour stays.
        let rest = [1.0, 5.0, 5.0, 5.0, 5.0 + 1.0 / 1024.0, 9.0];
        let (own, others) = spread(0.0, &rest, 2);
        assert_eq!((others.len(), others[0].0), (1, 1));
        assert!(1.0 < others[0].1 && others[0].1 < own && own < 5.0);
        // Dropped before the last of them, that one card moves into the room up to the neighbour.
        let (own, others) = spread(0.0, &rest, 3);
        assert_eq!(others.len(), 1);
        assert!(5.0 < own && own < others[0].1 && others[0].1 < rest[4]);
        // No room left between two neighbouring numbers: the column is numbered afresh.
        let next = f64::from_bits(1.0f64.to_bits() + 1);
        assert_eq!(
            spread(0.0, &[1.0, next, f64::from_bits(next.to_bits() + 1)], 1),
            (2048.0, vec![(0, 1024.0), (1, 3072.0), (2, 4096.0)])
        );
    }

    #[test]
    fn tied_cards_stand_in_one_order_for_the_board_and_for_a_drop() {
        let (dir, vault) = vault();
        std::fs::create_dir_all(dir.path().join("tasks")).unwrap();
        for name in ["a", "B", "c", "x"] {
            let text = "---\ntype: task\nnumber: 50\nstatus: review\nposition: 5\n---\n";
            vault
                .write(&format!("tasks/{name}.md"), text, Eol::Lf, None)
                .unwrap();
        }
        let board = |vault: &Vault| -> Vec<String> {
            let rows = vault
                .notes()
                .unwrap()
                .into_iter()
                .map(|path| crate::index::Row {
                    props: props(vault, &path),
                    title: String::new(),
                    path,
                })
                .collect();
            list(rows).into_iter().map(|row| row.path).collect()
        };
        // The folder lists a before B; the cards stand B, a, c, x. Dropped above `a`, x lands
        // between B and a, where the board showed the gap.
        assert_eq!(
            board(&vault),
            ["tasks/B.md", "tasks/a.md", "tasks/c.md", "tasks/x.md"]
        );
        place(
            &vault,
            &json!({ "path": "tasks/x.md", "before": "tasks/a.md" }),
        )
        .unwrap();
        assert_eq!(
            board(&vault),
            ["tasks/B.md", "tasks/x.md", "tasks/a.md", "tasks/c.md"]
        );
    }

    #[test]
    fn a_dropped_card_is_placed_from_the_notes_and_keeps_its_status_text() {
        let (_dir, vault) = vault();
        for (title, status) in [
            ("One", "In Progress"),
            ("Two", "in progress"),
            ("Three", "todo"),
        ] {
            record(&vault, &json!({ "title": title, "priority": "low" })).unwrap();
            let path = format!("tasks/{title}.md");
            let note = vault.read(&path).unwrap();
            let text = note
                .text
                .replace("status: todo", &format!("status: {status}"));
            vault
                .write(&path, &text, Eol::Lf, Some(&note.hash))
                .unwrap();
        }
        // Reordered inside its column: one note written, the status left as it was typed.
        let (_, written) = place(
            &vault,
            &json!({ "path": "tasks/Two.md", "before": "tasks/One.md" }),
        )
        .unwrap();
        assert_eq!(written.len(), 1);
        assert!(props(&vault, "tasks/Two.md")["position"].as_f64().unwrap() < 3_000_001.0);
        assert!(props(&vault, "tasks/One.md").get("position").is_none());
        assert_eq!(props(&vault, "tasks/One.md")["status"], "In Progress");
        // Dropped at the end of another column, with the status it was read with.
        place(
            &vault,
            &json!({ "path": "tasks/One.md", "before": null, "status": "todo", "expected": { "status": "In Progress" } }),
        )
        .unwrap();
        assert_eq!(props(&vault, "tasks/One.md")["status"], "todo");
        assert_eq!(props(&vault, "tasks/One.md")["position"], 3_000_004.0);
        assert!(place(
            &vault,
            &json!({ "path": "tasks/One.md", "before": "tasks/Two.md" })
        )
        .is_err());
    }

    #[test]
    fn clicked_path_wins_over_duplicate_task_numbers() {
        let (_dir, v) = vault();
        v.create(
            "tasks/One.md",
            "---\ntype: task\nnumber: 1\nstatus: todo\n---\n",
        )
        .unwrap();
        v.create(
            "tasks/Two.md",
            "---\ntype: task\nnumber: 1\nstatus: todo\n---\n",
        )
        .unwrap();
        record(
            &v,
            &json!({"path":"tasks/Two.md", "status":"ready, [雪]: \"yes\" \\done"}),
        )
        .unwrap();
        assert_eq!(props(&v, "tasks/One.md")["status"], "todo");
        assert_eq!(
            props(&v, "tasks/Two.md")["status"],
            "ready, [雪]: \"yes\" \\done"
        );
        assert!(record(&v, &json!({"path":"tasks/Two.md", "status":"bad\ncolumn"})).is_err());
        assert!(record(
            &v,
            &json!({"path":"tasks/Gone.md", "title":"One", "status":"done"})
        )
        .is_err());
    }

    #[test]
    fn a_task_gets_a_number_and_is_updated_not_made_twice() {
        let (_dir, v) = vault();
        let first = record(&v, &json!({ "title": "Fix CSV export over 50k rows", "priority": "high", "customer": "Northwind", "labels": ["Bug", "churn risk"], "text": "Third report." })).unwrap();
        assert_eq!(
            first,
            ("tasks/Fix CSV export over 50k rows.md".to_string(), 1)
        );
        let made = props(&v, &first.0);
        assert_eq!(
            (
                made["type"].clone(),
                made["number"].clone(),
                made["status"].clone()
            ),
            (json!("task"), json!(1), json!("todo"))
        );
        assert_eq!(made["labels"], json!(["bug", "churn risk"]));
        assert!(v
            .read(&first.0)
            .unwrap()
            .text
            .ends_with("\nThird report.\n"));

        let second = record(&v, &json!({ "title": "Audit log" })).unwrap();
        assert_eq!(second.1, 2);

        // The same title again, or its number, moves the task on instead of making another.
        assert_eq!(
            record(
                &v,
                &json!({ "title": "fix csv export over 50k rows", "status": "Doing" })
            )
            .unwrap()
            .1,
            1
        );
        assert_eq!(
            record(
                &v,
                &json!({ "key": "T-1", "assignee": "Pratham", "due": "2026-12-01" })
            )
            .unwrap()
            .1,
            1
        );
        let now = props(&v, &first.0);
        assert_eq!(
            (
                now["status"].clone(),
                now["assignee"].clone(),
                now["due"].clone()
            ),
            (json!("doing"), json!("Pratham"), json!("2026-12-01"))
        );
        assert_eq!(
            now["priority"],
            json!("high"),
            "what was not sent is left as it was"
        );
        assert_eq!(all(&v).unwrap().len(), 2);
    }

    #[test]
    fn a_task_cannot_be_put_anywhere_else_or_given_nonsense() {
        let (_dir, v) = vault();
        let (path, _) = record(&v, &json!({ "title": "../../outside" })).unwrap();
        assert!(path.starts_with("tasks/") && !path.contains(".."), "{path}");
        for bad in [
            json!({ "title": "x", "priority": "whenever" }),
            json!({ "title": "x", "due": "tomorrow" }),
            json!({ "key": "T-99", "status": "done" }),
            json!({ "status": "done" }),
            json!("just text"),
        ] {
            assert!(record(&v, &bad).is_err(), "{bad}");
        }
    }
}
