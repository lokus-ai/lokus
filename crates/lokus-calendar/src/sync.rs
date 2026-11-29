//! @part-of calendar
//! Keeping the local copy and the providers in step: first what was changed here is sent, in
//! the order it was made, then what changed there is read. A provider that cannot be reached
//! leaves everything waiting; nothing is lost and nothing is sent twice.

use std::path::Path;

use chrono::{Duration, TimeZone, Utc};
use serde_json::{json, Value};

use crate::model::{change_guests, differ, key, now, split, stamp, time, Event, Provider, Result};
use crate::provider::{self, Change};
use crate::store::{Queued, Store};

/// One at a time: the minute timer and a person pressing a button must not both send a change.
static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How much of the calendar is kept here: a month back, four months ahead.
fn window() -> (String, String) {
    let day = Utc::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .unwrap_or_default()
        .and_utc();
    (
        stamp(day - Duration::days(30)),
        stamp(day + Duration::days(120)),
    )
}

/// After a refused delete the calendar is read afresh, so the event (or the whole series) is
/// back as the provider has it.
fn restore(dir: &Path, q: &Queued) -> bool {
    let Ok((account, calendar, _)) = split(&q.key) else {
        return false;
    };
    Store::open(dir).is_ok_and(|store| store.set_position(account, calendar, None, "").is_ok())
}

/// Whether the provider already has this change. Asked before a change is sent a second time:
/// its first answer was lost, so it may have been acted on, and sending it again would email
/// the guests again.
async fn applied(dir: &Path, q: &Queued) -> Result<bool> {
    let (_, calendar, id) = split(&q.key)?;
    if q.op == "create" {
        // A new event carries an id of ours: the provider cannot make it twice.
        return Ok(false);
    }
    let account = Store::open(dir)?.account(&q.account)?;
    let mut ours: Option<Event> = serde_json::from_value(q.body["event"].clone()).ok();
    let series = ours
        .as_ref()
        .and_then(|e| e.series.clone())
        .filter(|_| q.body["scope"] == "all");
    let theirs = match provider::get(&account, calendar, series.as_deref().unwrap_or(id)).await {
        Err(e) if matches!(e.code, "missing" | "gone") => return Ok(q.op == "delete"),
        other => other?,
    };
    let changed: Vec<String> =
        serde_json::from_value(q.body["changed"].clone()).unwrap_or_default();
    Ok(match (q.op.as_str(), ours.as_mut()) {
        ("reply", _) => theirs.reply == q.body["answer"].as_str().unwrap_or("accepted"),
        ("update", Some(ours)) if !changed.is_empty() => {
            if series.is_some() && changed.iter().any(|c| c == "time") {
                // The series itself is compared with where it was to be moved to.
                let (Some(start), Some(end)) =
                    (q.body["to"]["start"].as_str(), q.body["to"]["end"].as_str())
                else {
                    return Ok(false);
                };
                ours.start = start.to_string();
                ours.end = end.to_string();
            }
            // The same moment written in another zone is the same time.
            if time(&ours.start).ok() == time(&theirs.start).ok()
                && time(&ours.end).ok() == time(&theirs.end).ok()
            {
                ours.start.clone_from(&theirs.start);
                ours.end.clone_from(&theirs.end);
            }
            let mut still = differ(&theirs, ours);
            // Guests: what this change did is there. The ones it added or made optional or
            // required are so, and the ones it removed are gone. What someone else did to the
            // other guests meanwhile does not make it unsent.
            if let Some(change) = [&q.body["series"], &q.body["delta"]]
                .into_iter()
                .find(|c| c.is_object())
            {
                // Kept as what it does to the list: it is there when doing it again to the
                // provider's list changes nothing. The date it was made from may not show it.
                let listed = |l: &[crate::model::Guest]| -> Vec<(String, bool)> {
                    l.iter()
                        .map(|g| (g.email.to_lowercase(), g.optional))
                        .collect()
                };
                let mut after = theirs.guests.clone();
                change_guests(&mut after, change);
                still.retain(|c| c != "guests");
                if listed(&after) != listed(&theirs.guests) {
                    still.push("guests".to_string());
                }
            } else if let Ok(was) =
                serde_json::from_value::<Vec<(String, bool)>>(q.body["was"]["guests"].clone())
            {
                let find = |e: &Event, who: &str| {
                    e.guests
                        .iter()
                        .find(|g| g.email.eq_ignore_ascii_case(who))
                        .map(|g| g.optional)
                };
                let before = |who: &str| {
                    was.iter()
                        .find(|(w, _)| w.eq_ignore_ascii_case(who))
                        .map(|(_, optional)| *optional)
                };
                let mine = ours.guests.iter().all(|g| {
                    before(&g.email) == Some(g.optional)
                        || find(&theirs, &g.email) == Some(g.optional)
                });
                let removed = was
                    .iter()
                    .any(|(w, _)| find(ours, w).is_none() && find(&theirs, w).is_some());
                if mine && !removed {
                    still.retain(|c| c != "guests");
                }
            }
            !changed.iter().any(|c| still.contains(c))
        }
        _ => false,
    })
}

async fn send(dir: &Path, q: &Queued) -> Result<()> {
    let account = Store::open(dir)?.account(&q.account)?;
    let (_, calendar, id) = split(&q.key)?;
    let event: Option<Event> = serde_json::from_value(q.body["event"].clone()).ok();
    let all = q.body["scope"] == "all";
    match q.op.as_str() {
        "create" => {
            let event = event.ok_or_else(|| crate::model::bad("nothing to create"))?;
            let made = provider::create(&account, calendar, &event, q.notify).await?;
            let store = Store::open(dir)?;
            store.rename(&q.key, &made.key)?;
            // A repeating event comes back as the series itself; its occurrences are read next,
            // and keeping both would show the first one twice, one of them standing for all.
            if made.repeat.is_some() && made.series.is_none() {
                return Ok(());
            }
            store.put(&made)
        }
        "update" => {
            let mut event = event.ok_or_else(|| crate::model::bad("nothing to change"))?;
            let changed: Vec<String> =
                serde_json::from_value(q.body["changed"].clone()).unwrap_or_default();
            let series = event.series.clone().filter(|_| all);
            let target = series.clone().unwrap_or_else(|| id.to_string());
            if series.is_some() && changed.iter().any(|c| c == "time") {
                // "All events": the whole series moves by as much as this occurrence did.
                // Worked out once and kept with the change: sent again, it is not moved twice.
                if let (Some(start), Some(end)) =
                    (q.body["to"]["start"].as_str(), q.body["to"]["end"].as_str())
                {
                    event.start = start.to_string();
                    event.end = end.to_string();
                } else {
                    let whole = provider::get(&account, calendar, &target).await?;
                    let was = time(q.body["was"]["start"].as_str().unwrap_or(&event.start))?;
                    let moved = time(&event.start)? - was;
                    let length = time(&event.end)? - time(&event.start)?;
                    let mut start = time(&whole.start)? + moved;
                    if event.all_day && !whole.all_day {
                        // Made all-day: the series' first day as its own zone has it, since the
                        // clock there may stand differently than on the date that was opened.
                        let zone: chrono_tz::Tz = whole.zone.parse().unwrap_or(chrono_tz::UTC);
                        // Moved to another day as well: by as many days as the opened date was.
                        let days = time(&event.start)?.date_naive()
                            - was.with_timezone(&zone).date_naive();
                        let day = time(&whole.start)?.with_timezone(&zone).date_naive() + days;
                        start = Utc.from_utc_datetime(&day.and_time(chrono::NaiveTime::MIN));
                    }
                    event.start = stamp(start);
                    event.end = stamp(start + length);
                    let mut body = q.body.clone();
                    body["to"] = json!({ "start": event.start, "end": event.end });
                    Store::open(dir)?.set_body(q.n, &body)?;
                }
            }
            if series.is_some() {
                event.repeat = event
                    .repeat
                    .or(q.body["was"]["repeat"].as_str().map(str::to_string));
            }
            // An "all events" guest change: for the dates that keep a list apart from the series'.
            let mut apart = None;
            if changed.iter().any(|c| c == "guests") {
                // The provider replaces the whole guest list, so each guest goes back with the
                // answer the provider holds this moment (for "all events", the series' own).
                let now = provider::get(&account, calendar, &target).await?;
                if series.is_some() {
                    // "All events": the change goes to the series' own list. Who was added
                    // joins it, who was taken off leaves it; a guest of this date alone is not
                    // invited to the rest, and the series' other guests stay. What the change
                    // does is kept with it; one queued before that was is read from how this
                    // date's list changed.
                    let was: Vec<(String, bool)> =
                        serde_json::from_value(q.body["was"]["guests"].clone()).unwrap_or_default();
                    let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
                    let here = std::mem::take(&mut event.guests);
                    let change = if q.body["series"].is_object() {
                        q.body["series"].clone()
                    } else {
                        let before =
                            |g: &crate::model::Guest| was.iter().find(|w| same(&w.0, &g.email));
                        json!({
                            "added": here.iter().filter(|g| before(g).is_none()).collect::<Vec<_>>(),
                            "removed": was.iter()
                                .filter(|w| !here.iter().any(|g| same(&g.email, &w.0)))
                                .map(|w| w.0.as_str())
                                .collect::<Vec<_>>(),
                            "roles": here.iter()
                                .filter(|g| before(g).is_some_and(|w| w.1 != g.optional))
                                .map(|g| (g.email.as_str(), g.optional))
                                .collect::<Vec<_>>(),
                        })
                    };
                    event.guests.clone_from(&now.guests);
                    change_guests(&mut event.guests, &change);
                    // The dates that keep a list of their own get the same change.
                    apart = Some((
                        change,
                        now.guests
                            .iter()
                            .map(|n| n.email.clone())
                            .collect::<Vec<_>>(),
                    ));
                } else if q.body["delta"].is_object() {
                    // A date's own list after a change to its series: the change is made to
                    // the list the provider holds now, so two of them in a row both stay.
                    event.guests.clone_from(&now.guests);
                    change_guests(&mut event.guests, &q.body["delta"]);
                    let listed = |e: &Event| -> Vec<(String, bool)> {
                        e.guests
                            .iter()
                            .map(|g| (g.email.clone(), g.optional))
                            .collect()
                    };
                    if listed(&event) == listed(&now) {
                        // Nothing of it to make on this date: nothing is sent for it.
                        return Ok(());
                    }
                }
                for g in &mut event.guests {
                    if let Some(n) = now.guests.iter().find(|n| n.email == g.email) {
                        g.reply.clone_from(&n.reply);
                    }
                }
            }
            if account.provider == Provider::Google && q.body["apart"] != true {
                if let Some((change, whole)) = apart {
                    // A date with guests of its own does not follow the series' list: the
                    // change is made there too, as a change of its own waiting behind this one,
                    // without a second email (the series' send tells who it has to). Queued
                    // once, before the series is sent: it survives a failure or the app closing,
                    // and is sent like any other change, each guest with the answer the provider
                    // holds then.
                    let store = Store::open(dir)?;
                    let same = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
                    let listed = |e: &Event| -> Vec<(String, bool)> {
                        e.guests
                            .iter()
                            .map(|g| (g.email.clone(), g.optional))
                            .collect()
                    };
                    // Each date is compared with the series as it is kept here (what most of
                    // its dates carry), not with the provider's list of this moment: the dates
                    // kept here have not been read again since an earlier change.
                    let kept = store.series_whole(&event)?.map(|w| w.0);
                    let whole: Vec<String> = kept
                        .as_ref()
                        .map_or(whole, |w| w.iter().map(|g| g.email.clone()).collect());
                    // A date whose guests are the same people in other roles keeps its own
                    // list at the provider as well.
                    let role = |g: &crate::model::Guest| {
                        kept.as_ref().is_none_or(|k| {
                            k.iter()
                                .any(|w| same(&w.email, &g.email) && w.optional == g.optional)
                        })
                    };
                    let own = |e: &Event| {
                        e.guests.len() != whole.len()
                            || e.guests
                                .iter()
                                .any(|g| !whole.iter().any(|w| same(w, &g.email)) || !role(g))
                    };
                    let mut dates = Vec::new();
                    // The opened date: whether it keeps a list of its own was seen when the
                    // change was made; for one queued before that was kept, from its list then.
                    let apart = change["own"].as_bool().unwrap_or_else(|| {
                        q.body["was"]["guests"].as_array().is_some_and(|was| {
                            was.len() != whole.len()
                                || was.iter().any(|w| {
                                    !whole
                                        .iter()
                                        .any(|n| same(n, w[0].as_str().unwrap_or_default()))
                                })
                        })
                    });
                    if apart {
                        dates.push((
                            q.key.clone(),
                            q.body["event"].clone(),
                            q.body["was"]["guests"].clone(),
                        ));
                    }
                    for mut date in store.series_dates(&event)? {
                        if date.key == q.key || !own(&date) {
                            continue;
                        }
                        // Whether or not the list kept here shows it: the change is made on
                        // the list the provider holds when this is sent.
                        let was = json!(listed(&date));
                        change_guests(&mut date.guests, &change);
                        dates.push((date.key.clone(), json!(date), was));
                    }
                    for (key, date, was) in dates {
                        store.queue(
                            &q.account,
                            &key,
                            "update",
                            &json!({ "event": date, "scope": "this", "changed": ["guests"],
                                "was": { "guests": was }, "after": q.n, "delta": change }),
                            false,
                        )?;
                    }
                    let mut body = q.body.clone();
                    if series.is_some() && changed.iter().any(|c| c == "time") {
                        // Kept with where the series was moved to, worked out above.
                        body["to"] = json!({ "start": event.start, "end": event.end });
                    }
                    body["apart"] = json!(true);
                    store.set_body(q.n, &body)?;
                }
            }
            let made =
                provider::update(&account, calendar, &target, &event, &changed, q.notify).await?;
            let store = Store::open(dir)?;
            if series.is_none() {
                store.put(&made)?;
            }
            Ok(())
        }
        "delete" => {
            let series = event.and_then(|e| e.series).filter(|_| all);
            match provider::delete(
                &account,
                calendar,
                series.as_deref().unwrap_or(id),
                q.notify,
            )
            .await
            {
                // Already gone there: a delete sent twice, or deleted elsewhere first.
                Err(e) if matches!(e.code, "missing" | "gone") => {}
                other => other?,
            }
            let store = Store::open(dir)?;
            match series {
                Some(series) => store.drop_series(&account.id, calendar, &series),
                None => store.drop_event(&q.key),
            }
        }
        "reply" => {
            let answer = q.body["answer"].as_str().unwrap_or("accepted");
            let series = event.and_then(|e| e.series).filter(|_| all);
            provider::reply(&account, calendar, series.as_deref().unwrap_or(id), answer).await
        }
        other => Err(crate::model::bad(format!("unknown change '{other}'"))),
    }
}

async fn pull(dir: &Path, account: &crate::model::Account) -> Result<usize> {
    let listed = provider::calendars(account).await?;
    Store::open(dir)?.keep_calendars(&account.id, &listed)?;
    let (from, to) = window();
    let mut read = 0;
    for calendar in listed {
        let (mut position, since) = Store::open(dir)?.position(&account.id, &calendar.id)?;
        // The window moves with the days: every few weeks it is read afresh.
        let old = since
            .and_then(|s| time(&s).ok())
            .is_none_or(|s| time(&from).is_ok_and(|f| f - s > Duration::days(21)));
        if old {
            position = None;
        }
        let (changes, next) =
            match provider::changes(account, &calendar.id, position.as_deref(), &from, &to).await {
                Err(e) if e.code == "gone" => {
                    position = None;
                    provider::changes(account, &calendar.id, None, &from, &to).await?
                }
                other => other?,
            };
        let store = Store::open(dir)?;
        if position.is_none() {
            store.clear_calendar(&account.id, &calendar.id)?;
        }
        let waiting: Vec<String> = store.waiting()?.into_iter().map(|q| q.key).collect();
        for change in changes {
            read += 1;
            match change {
                // What is still on its way out is not overwritten by what the provider had before.
                Change::Put(event) if !waiting.contains(&event.key) => store.put(&event)?,
                Change::Put(_) => {}
                Change::Gone(id) => store.drop_event(&key(&account.id, &calendar.id, &id))?,
            }
        }
        let since = if position.is_none() {
            from.clone()
        } else {
            since_of(&store, account, &calendar.id, &from)
        };
        store.set_position(
            &account.id,
            &calendar.id,
            Some(&next).filter(|n| !n.is_empty()).map(String::as_str),
            &since,
        )?;
    }
    Ok(read)
}

fn since_of(store: &Store, account: &crate::model::Account, calendar: &str, from: &str) -> String {
    store
        .position(&account.id, calendar)
        .ok()
        .and_then(|(_, since)| since)
        .unwrap_or_else(|| from.to_string())
}

/// Send what is waiting, then read what changed. Safe to call at any time, from anywhere.
pub async fn run(dir: &Path) -> Result<Value> {
    if !Store::exists(dir) {
        return Ok(
            json!({ "sent": 0, "refused": 0, "waiting": 0, "read": 0, "offline": false, "problems": [] }),
        );
    }
    let _one = RUNNING.lock().await;
    let (mut sent, mut refused, mut read, mut offline) = (0, 0, 0, false);
    // A change got no answer in time (the network coming or going): tried again soon.
    let mut unanswered = false;
    let mut problems: Vec<Value> = Vec::new();
    let mut stuck: Vec<String> = Vec::new();
    // One at a time, read afresh each time: sending a new event gives it the provider's id, and
    // the changes waiting behind it are renamed to follow.
    let mut seen: Vec<i64> = Vec::new();
    while let Some(q) = Store::open(dir)?
        .waiting()?
        .into_iter()
        .find(|q| !seen.contains(&q.n))
    {
        // A reply just given waits a moment: pressed again meanwhile, only the last one goes.
        if Store::open(dir)?.settling(q.n)? {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            continue;
        }
        seen.push(q.n);
        // A change the provider refused stays, with why; later changes to that event wait behind it.
        // So does one that follows a change still waiting (a date's own guest list, after the
        // series').
        let follows = q.body["after"].as_i64().is_some_and(|n| {
            Store::open(dir).is_ok_and(|s| s.waiting().is_ok_and(|w| w.iter().any(|w| w.n == n)))
        });
        if q.error.is_some() || follows || stuck.contains(&q.key) {
            stuck.push(q.key.clone());
            continue;
        }
        if !Store::open(dir)?.take(q.n)? {
            stuck.push(q.key.clone());
            continue;
        }
        // Handed over before with no answer (too slow, cut off, or the app was closed): the
        // provider is asked what it has before the change goes a second time.
        // A reply is looked up first as well: answered so already (here before, or on another
        // device), the organiser is not emailed a second time.
        let mut again = Store::open(dir)?.tried(q.n)? || q.op == "reply";
        Store::open(dir)?.set_tried(q.n)?;
        let mut q = q;
        let done = loop {
            if again {
                match applied(dir, &q).await {
                    Ok(true) => break Ok(()),
                    Ok(false) => {}
                    Err(e) => break Err(e),
                }
            }
            match send(dir, &q).await {
                // Tried once more straight away, having looked first.
                Err(e) if matches!(e.code, "slow" | "lost") && !again => {
                    again = true;
                    if let Some(now) = Store::open(dir)?
                        .waiting()?
                        .into_iter()
                        .find(|w| w.n == q.n)
                    {
                        q = now;
                    }
                }
                other => break other,
            }
        };
        match done {
            Ok(()) => {
                Store::open(dir)?.sent(q.n)?;
                sent += 1;
            }
            Err(e) if e.offline() => {
                Store::open(dir)?.untake(q.n)?;
                offline = true;
                break;
            }
            Err(e) if e.waits() => {
                // No answer in time. It waits and is sent again next round: a new event carries
                // an id of ours, so the provider cannot make it twice.
                Store::open(dir)?.untake(q.n)?;
                stuck.push(q.key.clone());
                unanswered = true;
            }
            Err(e) => {
                refused += 1;
                // A refused delete has no event left to show Retry on: the event comes back as
                // the provider has it, and can be deleted again from there.
                // Signed out, the delete stays and is sent after signing in again.
                if q.op == "delete" && e.code != "signed_out" && restore(dir, &q) {
                    Store::open(dir)?.sent(q.n)?;
                    problems.push(
                        json!({ "account": q.account, "code": e.code, "message": e.message }),
                    );
                    continue;
                }
                Store::open(dir)?.refused(q.n, &e.message)?;
                stuck.push(q.key.clone());
            }
        }
    }
    if !offline {
        for account in Store::open(dir)?.accounts()? {
            match pull(dir, &account).await {
                Ok(n) => read += n,
                Err(e) if e.offline() => {
                    offline = true;
                    break;
                }
                Err(e) => problems
                    .push(json!({ "account": account.id, "code": e.code, "message": e.message })),
            }
        }
    }
    let store = Store::open(dir)?;
    if !offline {
        store.set_setting("synced", &now())?;
    }
    Ok(
        json!({ "sent": sent, "refused": refused, "waiting": store.waiting()?.len(), "read": read,
        "offline": offline, "unanswered": unanswered, "problems": problems }),
    )
}
