//! @part-of core
//! Skills: something the assistant is asked to do the same way every time, written down once.
//!
//! A skill is one Markdown file named after it: a line saying when to use it, then the steps in
//! the person's own words. There are two places. `.lokus/skills/` in the workspace holds the
//! skills of that workspace; `.lokus/skills/` in the person's home folder holds the ones they
//! have everywhere. Neither is synced. When both have a skill of the same name, the
//! workspace's is the one used.
//!
//! The file is plain enough to write by hand:
//!
//! ```text
//! ---
//! when: the weekly update for the team is asked for
//! ---
//! 1. Read this week's customer notes.
//! 2. ...
//! ```
//!
//! A file with no such header is still a skill: its first line says when.

use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};

use crate::error::{CoreError, Result};
use crate::vault::{write_atomic, Vault, META_DIR};

const FOLDER: &str = "skills";
const MAX_BYTES: usize = 32 * 1024;
const WHEN_CHARS: usize = 200;

pub const WORKSPACE: &str = "workspace";
pub const PERSONAL: &str = "personal";

fn bad(message: &str) -> CoreError {
    CoreError::BadArgs {
        command: "skills".into(),
        message: message.into(),
    }
}

/// The person's home folder, where the skills they have everywhere live.
fn home() -> Option<PathBuf> {
    ["HOME", "USERPROFILE"]
        .iter()
        .find_map(std::env::var_os)
        .filter(|found| !found.is_empty())
        .map(PathBuf::from)
}

fn dir(vault: &Vault, place: &str) -> Result<PathBuf> {
    match place {
        WORKSPACE => {
            // A link in the workspace must not take its skills to a folder outside it.
            let dir = vault.root().join(META_DIR).join(FOLDER);
            let found = [dir.as_path(), dir.parent().unwrap_or(vault.root())]
                .into_iter()
                .find(|at| at.exists());
            match found.map(|at| at.canonicalize()) {
                Some(Ok(real)) if !real.starts_with(vault.root()) => Err(bad(
                    "this workspace's skills folder is a link to somewhere else",
                )),
                Some(Err(e)) => Err(e.into()),
                _ => Ok(dir),
            }
        }
        PERSONAL => home()
            .map(|home| home.join(META_DIR).join(FOLDER))
            .ok_or_else(|| bad("this computer has no home folder to keep personal skills in")),
        _ => Err(bad("place is workspace or personal")),
    }
}

/// A skill's name is its file name and what is typed after "/": lowercase letters, digits and dashes.
fn named(name: &str) -> Result<&str> {
    let ok = !name.is_empty()
        && name.len() <= 60
        && !name.starts_with('-')
        && !name.ends_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok {
        Ok(name)
    } else {
        Err(bad(
            "a skill's name is lowercase letters, digits and dashes, like weekly-update",
        ))
    }
}

/// When to use it, and the steps, from the file's text.
fn parts(text: &str) -> (String, String) {
    let text = text.trim_start_matches('\u{feff}');
    if let Some(rest) = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
    {
        let mut when = String::new();
        let mut at = 0;
        for line in rest.split_inclusive('\n') {
            at += line.len();
            let line = line.trim();
            if line == "---" {
                return (when, rest[at..].trim().to_string());
            }
            if let Some(said) = line.strip_prefix("when:") {
                when = said.trim().trim_matches('"').to_string();
            }
        }
    }
    let first = text.lines().find(|line| !line.trim().is_empty());
    let when = first
        .unwrap_or_default()
        .trim()
        .trim_start_matches('#')
        .trim();
    (
        when.chars().take(WHEN_CHARS).collect(),
        text.trim().to_string(),
    )
}

fn read_in(vault: &Vault, place: &str, name: &str) -> Option<Value> {
    let path = dir(vault, place).ok()?.join(format!("{name}.md"));
    // A plain file only: a link could show the assistant a file from anywhere.
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() as usize > MAX_BYTES {
        return None;
    }
    let (when, text) = parts(&fs::read_to_string(path).ok()?);
    Some(json!({ "name": name, "when": when, "text": text, "place": place }))
}

/// Every skill by name, the workspace's first, without the steps.
pub fn list(vault: &Vault) -> Vec<Value> {
    let mut found: Vec<Value> = Vec::new();
    for place in [WORKSPACE, PERSONAL] {
        let Ok(entries) = dir(vault, place).and_then(|dir| Ok(fs::read_dir(dir)?)) else {
            continue;
        };
        let mut names: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let file = entry.file_name().into_string().ok()?;
                let name = file.strip_suffix(".md")?;
                named(name).ok().map(str::to_string)
            })
            .collect();
        names.sort();
        for name in names {
            if found.iter().any(|skill| skill["name"] == name.as_str()) {
                continue;
            }
            if let Some(mut skill) = read_in(vault, place, &name) {
                skill.as_object_mut().map(|skill| skill.remove("text"));
                found.push(skill);
            }
        }
    }
    found
}

/// One skill with its steps: the workspace's if it has one of that name, else the personal one.
/// Naming a place reads that one, which is how a personal skill under a workspace one is reached.
pub fn read(vault: &Vault, name: &str, place: Option<&str>) -> Result<Value> {
    let name = named(name)?;
    let places = match place {
        Some(place) => {
            dir(vault, place)?;
            vec![place]
        }
        None => vec![WORKSPACE, PERSONAL],
    };
    places
        .iter()
        .find_map(|place| read_in(vault, place, name))
        .ok_or_else(|| CoreError::NotFound(format!("skill {name}")))
}

/// Write a skill, new or changed, in one of the two places.
pub fn save(vault: &Vault, name: &str, when: &str, text: &str, place: &str) -> Result<()> {
    let name = named(name)?;
    let when = when.split_whitespace().collect::<Vec<_>>().join(" ");
    if when.is_empty() || when.chars().count() > WHEN_CHARS {
        return Err(bad(
            "'when' is one line, up to 200 characters, saying when the skill is used",
        ));
    }
    let text = text.trim();
    if text.is_empty() || text.len() > MAX_BYTES - 1024 {
        return Err(bad(
            "'text' is the steps of the skill, up to about 30,000 characters",
        ));
    }
    let dir = dir(vault, place)?;
    fs::create_dir_all(&dir)?;
    write_atomic(
        &dir.join(format!("{name}.md")),
        format!("---\nwhen: {when}\n---\n{text}\n").as_bytes(),
    )
}

/// Delete a skill from one place. Says nothing was there rather than passing silently.
pub fn remove(vault: &Vault, name: &str, place: &str) -> Result<()> {
    let name = named(name)?;
    let path = dir(vault, place)?.join(format!("{name}.md"));
    if !path.is_file() {
        return Err(CoreError::NotFound(format!("{place} skill {name}")));
    }
    fs::remove_file(path)?;
    Ok(())
}
