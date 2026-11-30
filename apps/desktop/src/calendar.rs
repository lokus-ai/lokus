//! @part-of desktop
//! The calendar inside the app: its commands, and the look at the providers once a minute.
//! The calendar itself is `lokus-calendar`; this only says where its local copy is kept, opens
//! the browser for a sign-in, and tells the window when something changed.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::Shell;

pub fn dir(app: &AppHandle) -> Option<PathBuf> {
    // The scripted flow and development point this elsewhere, as the command line does.
    if let Some(dir) = std::env::var_os("LOKUS_CALENDAR_DIR").filter(|d| !d.is_empty()) {
        return Some(dir.into());
    }
    app.path().app_config_dir().ok()
}

fn open(url: &str) {
    let _ = open::that(url);
}

fn root(app: &AppHandle) -> Option<PathBuf> {
    Some(app.state::<Shell>().core()?.vault.root().to_path_buf())
}

/// The calendar's tools for the assistant; none until an account is connected.
pub fn tools(app: &AppHandle) -> Option<lokus_ai::Local> {
    let dir = dir(app)?;
    if !lokus_calendar::Store::exists(&dir) {
        return None;
    }
    let mut local = lokus_calendar::assistant(dir, root(app), open);
    // A change the assistant made is told to every window, as one made in a window is.
    let (run, app) = (local.run.clone(), app.clone());
    local.run = std::sync::Arc::new(move |tool: String, input: Value| {
        let (run, app) = (run.clone(), app.clone());
        Box::pin(async move {
            let writes = lokus_calendar::command_of(&tool).is_some_and(|name| {
                lokus_calendar::COMMANDS
                    .iter()
                    .any(|c| c.name == name && c.writes)
            });
            let done = run(tool, input).await;
            if writes && done.is_ok() {
                let _ = app.emit("calendar:synced", json!({ "changed": true }));
            }
            done
        })
    });
    Some(local)
}

/// "24-hour time" in the Mac's Date & Time settings, read once: true or false when it is set
/// there, nothing when the language's own habit applies.
fn hours24() -> Option<bool> {
    static SET: std::sync::OnceLock<Option<bool>> = std::sync::OnceLock::new();
    *SET.get_or_init(|| {
        let set = |key: &str| {
            cfg!(target_os = "macos")
                && std::process::Command::new("defaults")
                    .args(["read", "-g", key])
                    .output()
                    .is_ok_and(|o| o.status.success() && o.stdout.starts_with(b"1"))
        };
        if set("AppleICUForce24HourTime") {
            Some(true)
        } else if set("AppleICUForce12HourTime") {
            Some(false)
        } else {
            None
        }
    })
}

#[tauri::command]
pub async fn calendar_run(
    app: AppHandle,
    name: String,
    args: Option<Value>,
    root: Option<String>,
) -> Result<Value, Value> {
    // The window names the folder it shows, as for a core command: a meeting note or busy times
    // never go into a folder another window opened since.
    let folder = self::root(&app);
    if root.is_some_and(|root| folder.as_deref() != Some(std::path::Path::new(&root))) {
        return Err(
            json!({ "code": "vault_changed", "message": "The workspace changed. Try again in the original workspace." }),
        );
    }
    let dir =
        dir(&app).ok_or_else(|| json!({ "code": "config", "message": "no settings folder" }))?;
    let done = lokus_calendar::run(
        &dir,
        folder.as_deref(),
        &name,
        &args.unwrap_or(Value::Null),
        &open,
    )
    .await;
    // The Mac's own choice of 12 or 24 hours goes with the status: the web view's locale does not carry it.
    let done = done.map(|mut v| {
        if name == "calendar.status" {
            v["hours24"] = json!(hours24());
        }
        v
    });
    // Every window shows the same events and the same count of what waits.
    if done.is_ok()
        && lokus_calendar::COMMANDS
            .iter()
            .any(|c| c.name == name && c.writes)
    {
        let _ = app.emit("calendar:synced", json!({ "changed": true }));
    }
    done.map_err(|e| e.body())
}

/// One round: send what waits, read what changed, and write this person's busy times into the
/// open folder when it is a team's. Tells the window only when something moved.
/// One round. True when something is still waiting because the network was not there, or gave no answer.
async fn round(app: &AppHandle, dir: &std::path::Path) -> bool {
    let Ok(done) = lokus_calendar::sync::run(dir).await else {
        return false;
    };
    let team = root(app).filter(|root| root.join(".lokus/team.json").is_file());
    let wrote = team
        .and_then(|root| lokus_calendar::team::publish(dir, &root).ok())
        .is_some_and(|w| w["written"] == true);
    let moved = wrote
        || ["sent", "refused", "read"]
            .iter()
            .any(|k| done[k].as_u64().unwrap_or(0) > 0);
    let _ = app.emit("calendar:synced", json!({ "changed": moved, "sync": done }));
    let held = (done["offline"] == true || done["unanswered"] == true)
        && done["waiting"].as_u64().unwrap_or(0) > 0;
    HELD.store(held, Ordering::Relaxed);
    held
}

/// The last round, whoever asked for it, left a change held back by a missing network.
static HELD: AtomicBool = AtomicBool::new(false);

/// While the app is open, look at the start and then once a minute. With no account connected a round is one look
/// for a file that is not there: nothing is opened and nothing is asked of anyone.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // The first look comes right after the start, whichever screen is open: a change cut
        // off when the app was last closed is settled then, not a minute later.
        tokio::time::sleep(Duration::from_secs(2)).await;
        loop {
            if let Some(dir) = dir(&app).filter(|dir| lokus_calendar::Store::exists(dir)) {
                round(&app, &dir).await;
            }
            // With a change held back by a missing network the next look is five seconds on,
            // so it goes within seconds of the network returning. The change may have been
            // made, and found held, by the window's own round during this minute.
            for _ in 0..12 {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if HELD.load(Ordering::Relaxed) {
                    break;
                }
            }
        }
    });
}

/// The same round, asked for by the window (after a change, or "Sync now").
#[tauri::command]
pub async fn calendar_sync(app: AppHandle) -> Result<(), Value> {
    if let Some(dir) = dir(&app).filter(|dir| lokus_calendar::Store::exists(dir)) {
        round(&app, &dir).await;
    }
    Ok(())
}
