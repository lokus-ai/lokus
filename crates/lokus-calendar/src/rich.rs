//! @part-of calendar
//! An event's notes as formatted text. Google hands a description as a small subset of HTML;
//! people also type markdown or plain text. All three become one tree of blocks and runs of
//! text that the UI draws as elements it makes itself: no HTML reaches the window, so a script,
//! a style or an image in a description is only dropped words, and a link is kept only when
//! it is http, https or mailto. The description itself is never changed by this.

use crate::model::{bad, Result};
use serde::Serialize;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Run {
    pub text: String,
    #[serde(skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub italic: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub underline: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub strike: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub code: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// A paragraph, a heading, a quote, a list item (`bullet` or `number`, with its depth) or
/// preformatted text. A line break inside one is a "\n" in a run's text.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Block {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "is_zero")]
    pub depth: u8,
    /// The number of a numbered item.
    #[serde(skip_serializing_if = "is_zero_32")]
    pub number: u32,
    pub runs: Vec<Run>,
}

fn is_zero(n: &u8) -> bool {
    *n == 0
}
fn is_zero_32(n: &u32) -> bool {
    *n == 0
}

/// The description as blocks: HTML when it has tags, otherwise markdown (plain text is
/// markdown with nothing marked).
pub fn rich(description: &str) -> Vec<Block> {
    let mut blocks = if typed_with_tags(description) {
        markdown(&tags_as_marks(description))
    } else if looks_like_html(description) {
        html(description)
    } else {
        markdown(description)
    };
    for b in &mut blocks {
        trim(&mut b.runs);
    }
    blocks.retain(|b| !b.runs.is_empty());
    blocks
}

/// What the description field shows for editing: Google's HTML as the markdown that reads the
/// same, so nobody edits tags; anything else as it is.
pub fn source(description: &str) -> String {
    if !looks_like_html(description) || typed_with_tags(description) {
        return description.to_string();
    }
    let parts: Vec<String> = pieces(description).into_iter().map(|p| p.1).collect();
    parts.join("\n\n")
}

/// What is kept when the description field is left holding `typed`: the description as it was
/// when nothing was changed. HTML stays HTML, so Google shows the edit formatted, and only what
/// was changed is written anew: every other stretch keeps the HTML it had.
///
/// One rule guards it. What the field cannot show as text (a picture, a table's rows and cells,
/// anything embedded) is carried through as it was, tag for tag; a change that would lose or
/// alter any of it is refused in words and the description stays as the provider has it.
/// Emptying the whole field empties the description: that is asked for, not lost.
pub fn kept(was: &str, typed: &str) -> Result<String> {
    if !looks_like_html(was) || typed_with_tags(was) || typed.trim().is_empty() {
        return Ok(typed.to_string());
    }
    // The paragraphs not changed are told by where they stand, counted from the start and from
    // the end. Where two that read the same but are not written the same stand together, the
    // two ways of counting can disagree about which was changed; then it is not guessed.
    let out = anew(was, typed, false)?;
    if anew(was, typed, true)? != out {
        return Err(bad("Two paragraphs here read the same but do not look the same, and this change could be to either. Change them one at a time, or change it where the event was made."));
    }
    if unsaid(&out) != unsaid(was) {
        return Err(bad("This change would lose a picture or a table's layout, which cannot be shown here. Change only the words around it, or change it where the event was made."));
    }
    Ok(out)
}

/// The tags of what the field cannot show as text, in order, as they are written.
fn unsaid(html_text: &str) -> Vec<&str> {
    const UNSAID: [&str; 17] = [
        "img", "picture", "source", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "svg",
        "video", "audio", "iframe", "object", "embed", "canvas",
    ];
    let (mut out, mut at) = (Vec::new(), 0);
    while let Some(open) = html_text[at..].find('<').map(|n| at + n) {
        at = open + 1;
        if !html_text[at..].starts_with(|c: char| c.is_ascii_alphabetic()) {
            continue;
        }
        let Some(end) = tag_end(&html_text[open..]).map(|n| open + n) else {
            break;
        };
        let name = html_text[at..end]
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if UNSAID.contains(&name.as_str()) {
            out.push(&html_text[open..=end]);
        }
        at = end + 1;
    }
    out
}

/// Where the mark that stands between two stretches first comes in `text`, not counting one inside a
/// fenced block of code: a blank line in code is the code's own, and the block is one stretch.
fn outside_fence(text: &str, sep: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(at) = text[from..].find(sep).map(|n| from + n) {
        let fences = text[..at]
            .lines()
            .filter(|l| l.trim_start().starts_with("```"))
            .count();
        if fences % 2 == 0 {
            return Some(at);
        }
        from = at + sep.len();
    }
    None
}

/// The description with `typed` in the field, before the guards in `kept` look at it. What was
/// not changed is told by where it stands: the run that reads as it did from the start and the
/// run that reads as it did up to the end keep their HTML; `from_end` counts the end's run first.
fn anew(was: &str, typed: &str, from_end: bool) -> Result<String> {
    let parts = leaves(was);
    let before = |i: usize| if i > 0 { parts[i - 1].sep } else { "\n\n" };
    let (mut rest, mut head, mut tail) = (typed, 0, parts.len());
    for front in [!from_end, from_end] {
        while front && head < tail {
            match rest.strip_prefix(parts[head].said.as_str()) {
                Some("") => rest = "",
                Some(after) if after.starts_with(parts[head].sep) => {
                    rest = &after[parts[head].sep.len()..];
                }
                _ => break,
            }
            head += 1;
        }
        while !front && tail > head {
            match rest.strip_suffix(parts[tail - 1].said.as_str()) {
                Some("") => rest = "",
                Some(left) if left.ends_with(before(tail - 1)) => {
                    rest = &left[..left.len() - before(tail - 1).len()];
                }
                _ => break,
            }
            tail -= 1;
        }
    }
    let mid = &parts[head..tail];
    let first_of_piece =
        |i: usize| i == 0 || parts.get(i).is_none_or(|l| l.piece != parts[i - 1].piece);
    if let Some(out) = paired(was, mid, rest) {
        return out;
    }
    // Cells: what was changed is written cell by cell, each found by the marks that stand
    // between them, so whatever stands between two changed ones stays.
    let mut each: Vec<String> = Vec::new();
    let mut left = rest;
    for (i, leaf) in mid.iter().enumerate() {
        let cut = if i + 1 == mid.len() {
            Some(left.len())
        } else {
            outside_fence(left, leaf.sep)
        };
        let Some(cut) = cut else { break };
        // One between two changed ones that reads as it did keeps the HTML it had.
        each.push(if left[..cut] == leaf.said {
            was[leaf.at.0..leaf.at.1].to_string()
        } else if leaf.cell {
            in_cell(&left[..cut], leaf.inline)
        } else {
            written(&left[..cut])
        });
        left = left.get(cut + leaf.sep.len()..).unwrap_or_default();
    }
    if !mid.is_empty() && each.len() == mid.len() {
        let mut out = was[..mid[0].at.0].to_string();
        for (i, html) in each.iter().enumerate() {
            out.push_str(html);
            let till = mid.get(i + 1).map_or(mid[i].at.1, |next| next.at.0);
            out.push_str(&was[mid[i].at.1..till]);
        }
        out.push_str(&was[mid[mid.len() - 1].at.1..]);
        return Ok(out);
    }
    if mid.iter().all(|l| !l.cell) && (!mid.is_empty() || first_of_piece(head)) {
        let from = mid.first().map_or_else(
            || parts.get(head).map_or(was.len(), |l| l.whole.0),
            |l| l.at.0,
        );
        let to = mid.last().map_or(from, |l| l.at.1);
        return Ok(format!("{}{}{}", &was[..from], written(rest), &was[to..]));
    }
    // Not to be told apart cell by cell (a line put in between two cells, a mark between cells
    // taken out): the whole pieces that were touched are written anew.
    let mut wide = rest.to_string();
    let (low, high) = match (mid.first(), mid.last()) {
        (Some(a), Some(b)) => (a.piece, b.piece),
        _ => (parts[head].piece, parts[head].piece),
    };
    while head > 0 && parts[head - 1].piece == low {
        head -= 1;
        wide = format!("{}{}{wide}", parts[head].said, parts[head].sep);
    }
    while tail < parts.len() && parts[tail].piece == high {
        wide = format!("{wide}{}{}", before(tail), parts[tail].said);
        tail += 1;
    }
    Ok(format!(
        "{}{}{}",
        &was[..parts[head].whole.0],
        written(&wide),
        &was[parts[tail - 1].whole.1..]
    ))
}

/// `text` as the stretches a blank line parts it into; a blank line inside a fenced block of
/// code is the code's own and parts nothing.
fn stretches(text: &str) -> Vec<&str> {
    let (mut out, mut left) = (Vec::new(), text);
    while let Some(cut) = outside_fence(left, "\n\n") {
        out.push(&left[..cut]);
        left = &left[cut + 2..];
    }
    out.push(left);
    out
}

/// Whether a paragraph's HTML carries what the field cannot show and `written` cannot write
/// again: colours, sizes, faces of letters.
fn styled(html_text: &str) -> bool {
    let low = html_text.to_ascii_lowercase();
    low.contains("style=") || low.contains("<font")
}

/// The changed paragraphs `mid` (the ones between the run not changed at the start and the run
/// not changed at the end), with `typed` standing where they stood. They are paired with what
/// was typed by where they stand and by nothing else, never by looking for the same words:
/// - as many typed as there were: the first with the first and so on; one that reads as it did
///   keeps its HTML, the others are written anew, each in its own place, so what stands between
///   them stays;
/// - more or fewer: they are written anew as one run.
///
/// A paragraph written anew loses what the field cannot show (colours, sizes). That is given up
/// only when it was certainly changed: its words no longer stand as a paragraph in what was
/// typed. If they still do (it was moved, or too much changed around it to tell), the change is
/// refused, not guessed at.
/// None when the stretches are not paragraphs (cells are told apart by their own marks).
fn paired(was: &str, mid: &[Leaf], typed: &str) -> Option<Result<String>> {
    let (last, rest) = mid.split_last()?;
    if last.cell || rest.iter().any(|l| l.cell || l.sep != "\n\n") {
        return None;
    }
    let new = if typed.is_empty() {
        Vec::new()
    } else {
        stretches(typed)
    };
    let html = |l: &Leaf| &was[l.at.0..l.at.1];
    let stays = |i: usize| new.len() == mid.len() && new[i] == mid[i].said;
    let anew: Vec<&str> = (0..new.len())
        .filter(|i| !stays(*i))
        .map(|i| new[i])
        .collect();
    let lost =
        |(i, l): (usize, &Leaf)| !stays(i) && styled(html(l)) && anew.contains(&l.said.as_str());
    if mid.iter().enumerate().any(lost) {
        return Some(Err(bad("A paragraph with colours or sizes of letters, which cannot be shown here, would lose them: it still reads the same, but this change moves it or changes too much around it to tell. Make the changes one at a time, or change it where the event was made.")));
    }
    let mut out = was[..mid[0].at.0].to_string();
    if new.len() == mid.len() {
        for (i, leaf) in mid.iter().enumerate() {
            if stays(i) {
                out.push_str(html(leaf));
            } else {
                out.push_str(&written(new[i]));
            }
            if let Some(next) = mid.get(i + 1) {
                out.push_str(&was[leaf.at.1..next.at.0]);
            }
        }
    } else {
        out.push_str(&written(typed));
    }
    out.push_str(&was[last.at.1..]);
    Some(Ok(out))
}

/// One stretch of Google's HTML that is edited by itself: a top-level piece, or one cell of a
/// table (or one paragraph in such a cell).
struct Leaf {
    /// Where it stands in the HTML.
    at: (usize, usize),
    /// The markdown that reads the same.
    said: String,
    /// What stands between it and the next one in the field.
    sep: &'static str,
    /// Which top-level piece it is of, and where that stands.
    piece: usize,
    whole: (usize, usize),
    cell: bool,
    /// A cell's words with no paragraph of their own around them.
    inline: bool,
}

/// What a cell holds once `typed` was put in it.
fn in_cell(typed: &str, inline: bool) -> String {
    let html = written(typed);
    match html
        .strip_prefix("<p>")
        .and_then(|h| h.strip_suffix("</p>"))
    {
        Some(words) if inline && !words.contains("<p>") => words.to_string(),
        _ => html,
    }
}

/// Google's HTML as what is edited by itself, in order. A table is its cells when the field's
/// text for it is exactly theirs with the marks between; otherwise it is one piece like any.
fn leaves(html_text: &str) -> Vec<Leaf> {
    let mut out = Vec::new();
    let mut from = 0;
    for (n, (piece, said, own)) in pieces(html_text).into_iter().enumerate() {
        let to = from + piece.len();
        let whole = out.len();
        if let Some(cells) = cells(&piece) {
            let mut left = said.as_str();
            for (at, text, inline) in cells {
                let Some(after) = left.strip_prefix(text.as_str()) else {
                    left = "?";
                    break;
                };
                let sep = [" | ", "\n\n", "\n"]
                    .into_iter()
                    .find(|s| after.starts_with(s))
                    .unwrap_or("\n\n");
                left = after.get(sep.len()..).unwrap_or_default();
                out.push(Leaf {
                    at: (from + at.0, from + at.1),
                    said: text,
                    sep,
                    piece: n,
                    whole: (from, to),
                    cell: true,
                    inline,
                });
            }
            if left.is_empty() && out.len() > whole {
                if let Some(last) = out.last_mut() {
                    last.sep = "\n\n";
                }
                from = to;
                continue;
            }
            out.truncate(whole);
        }
        out.push(Leaf {
            // Only its own words are written anew: what rides with it and says nothing stays.
            at: (from + own.0, from + own.1),
            said,
            sep: "\n\n",
            piece: n,
            whole: (from, to),
            cell: false,
            inline: false,
        });
        from = to;
    }
    out
}

/// A table's cell: where its content stands in the piece, its markdown, whether it is bare words.
type Cell = ((usize, usize), String, bool);

/// The cells of a piece that is a table, each with where its content stands, the markdown it
/// reads as and whether it is bare words; a cell that says nothing is left out. None for what
/// is no table, or holds a table in a table.
fn cells(piece: &str) -> Option<Vec<Cell>> {
    const BLOCKS: [&str; 12] = [
        "p",
        "div",
        "ul",
        "ol",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "blockquote",
        "pre",
    ];
    let mut out = Vec::new();
    let (mut at, mut tables, mut open, mut blocks) = (0, 0usize, None::<usize>, false);
    while let Some(lt) = piece[at..].find('<').map(|n| at + n) {
        if !piece[lt + 1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
            at = lt + 1;
            continue;
        }
        let end = lt + tag_end(&piece[lt..])?;
        let tag = &piece[lt + 1..end];
        let name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        at = end + 1;
        let closing = tag.starts_with('/');
        match name.as_str() {
            "table" if !closing => {
                tables += 1;
                if tables > 1 {
                    return None;
                }
            }
            "td" | "th" | "tr" | "table" => {
                if let Some(start) = open.take() {
                    let inner = &piece[start..lt];
                    if blocks {
                        let mut sub = start;
                        for (html, said, _) in pieces(inner) {
                            if !said.is_empty() {
                                out.push(((sub, sub + html.len()), said, false));
                            }
                            sub += html.len();
                        }
                    } else {
                        let said = marked_up(&cleaned(html(inner)));
                        if !said.is_empty() {
                            out.push(((start, lt), said, true));
                        }
                    }
                }
                if !closing && name != "tr" {
                    open = Some(at);
                    blocks = false;
                }
            }
            n if open.is_some() && BLOCKS.contains(&n) => blocks = true,
            _ => {}
        }
    }
    (tables == 1).then_some(out)
}

/// Google's HTML cut into its top-level pieces, each with the markdown that reads the same.
/// A piece that says nothing (a spacer, a picture, a table of pictures) rides with the one
/// before it; the third part is where the piece's own words stand in it, without such riders.
fn pieces(html_text: &str) -> Vec<(String, String, (usize, usize))> {
    const BLOCKS: [&str; 13] = [
        "p",
        "div",
        "ul",
        "ol",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "blockquote",
        "pre",
        "table",
    ];
    let mut cuts = vec![0];
    let (mut depth, mut at) = (0usize, 0);
    while let Some(open) = html_text[at..].find('<').map(|n| at + n) {
        // A "<" that opens no tag is a word.
        if !html_text[open + 1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
            at = open + 1;
            continue;
        }
        let Some(end) = tag_end(&html_text[open..]).map(|n| open + n) else {
            break;
        };
        let tag = &html_text[open + 1..end];
        let name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        at = end + 1;
        if !BLOCKS.contains(&name.as_str()) {
            continue;
        }
        if tag.starts_with('/') {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                cuts.push(at);
            }
        } else {
            if depth == 0 {
                cuts.push(open);
            }
            depth += 1;
        }
    }
    cuts.push(html_text.len());
    let mut out: Vec<(String, String, (usize, usize))> = Vec::new();
    // What says nothing before the first piece that does.
    let mut silent = String::new();
    for pair in cuts.windows(2).filter(|p| p[0] < p[1]) {
        let piece = &html_text[pair[0]..pair[1]];
        let said = marked_up(&cleaned(html(piece)));
        match out.last_mut() {
            Some(last) if said.is_empty() => last.0.push_str(piece),
            _ if said.is_empty() => silent.push_str(piece),
            _ => {
                let lead = std::mem::take(&mut silent);
                let own = (lead.len(), lead.len() + piece.len());
                out.push((lead + piece, said, own));
            }
        }
    }
    if out.is_empty() && !silent.is_empty() {
        let all = (0, silent.len());
        out.push((silent, String::new(), all));
    }
    out
}

fn cleaned(mut blocks: Vec<Block>) -> Vec<Block> {
    for b in &mut blocks {
        trim(&mut b.runs);
    }
    blocks.retain(|b| !b.runs.is_empty());
    blocks
}

/// Blocks as the markdown that reads back as the same blocks.
fn marked_up(blocks: &[Block]) -> String {
    let mut out = String::new();
    let mut last = "";
    for b in blocks {
        let list = |k: &str| k == "bullet" || k == "number";
        if !out.is_empty() {
            out.push_str(if list(b.kind) && list(last) {
                "\n"
            } else {
                "\n\n"
            });
        }
        last = b.kind;
        let mut words: String = b.runs.iter().map(marked).collect();
        if b.kind == "paragraph" {
            // A line that would read as a list, a heading or a quote is kept as words.
            words = words
                .split('\n')
                .map(|line| {
                    let reads = markdown(line).first().map_or("paragraph", |m| m.kind);
                    format!("{}{line}", if reads == "paragraph" { "" } else { "\\" })
                })
                .collect::<Vec<_>>()
                .join("\n");
        }
        let pad = "  ".repeat(usize::from(b.depth));
        match b.kind {
            "heading" => out.push_str(&format!(
                "{} {words}",
                "#".repeat(b.number.clamp(1, 6) as usize)
            )),
            "bullet" => out.push_str(&format!("{pad}- {words}")),
            "number" => out.push_str(&format!("{pad}{}. {words}", b.number)),
            "quote" => out.push_str(&format!("> {}", words.replace('\n', "\n> "))),
            "pre" => out.push_str(&format!("```\n{}\n```", plain(&b.runs))),
            _ => out.push_str(&words),
        }
    }
    out
}

/// Typed markdown as the HTML Google keeps. Always read as markdown: a typed "<script>" is
/// words, and is written as words.
fn written(typed: &str) -> String {
    let mut out = String::new();
    // Open lists, innermost last: whether it is numbered, and whether an item is open in it.
    let mut lists: Vec<(bool, bool)> = Vec::new();
    let close = |out: &mut String, (numbered, item): (bool, bool)| {
        if item {
            out.push_str("</li>");
        }
        out.push_str(if numbered { "</ol>" } else { "</ul>" });
    };
    for b in cleaned(markdown(typed)) {
        let numbered = b.kind == "number";
        let want = match b.kind {
            "bullet" | "number" => usize::from(b.depth) + 1,
            _ => 0,
        };
        while lists.len() > want {
            if let Some(list) = lists.pop() {
                close(&mut out, list);
            }
        }
        if want > 0 && lists.len() == want && lists.last().is_some_and(|l| l.0 != numbered) {
            if let Some(list) = lists.pop() {
                close(&mut out, list);
            }
        }
        while lists.len() < want {
            lists.push((numbered, false));
            out.push_str(if numbered { "<ol>" } else { "<ul>" });
        }
        let words: String = b.runs.iter().map(tagged).collect();
        if let Some(list) = lists.last_mut() {
            if list.1 {
                out.push_str("</li>");
            }
            list.1 = true;
            out.push_str(&format!("<li>{words}"));
            continue;
        }
        let tag = match b.kind {
            "heading" => format!("h{}", b.number.clamp(1, 6)),
            "quote" => "blockquote".to_string(),
            "pre" => "pre".to_string(),
            _ => "p".to_string(),
        };
        out.push_str(&format!("<{tag}>{words}</{tag}>"));
    }
    while let Some(list) = lists.pop() {
        close(&mut out, list);
    }
    out
}

fn plain(runs: &[Run]) -> String {
    runs.iter().map(|r| r.text.as_str()).collect()
}

/// The characters that mark something in a line of markdown.
const MARKS: &str = "\\*_[]`~+";

/// A run as markdown. Words that would read as marks (a literal `*x*` or `[a](b)`) get a
/// backslash before each such character, and only then.
fn marked(r: &Run) -> String {
    let mut t = r.text.clone();
    if !r.code {
        let mut w = Writer::default();
        inline(&mut w, &t);
        let as_is = w.blocks.first().is_some_and(|b| {
            b.runs.iter().all(|x| {
                Run {
                    text: String::new(),
                    href: None,
                    ..x.clone()
                } == Run::default()
            }) && plain(&b.runs) == t
        });
        if !as_is && !t.trim().is_empty() {
            t = t
                .chars()
                .flat_map(|c| MARKS.contains(c).then_some('\\').into_iter().chain([c]))
                .collect();
        }
    }
    if r.code {
        t = format!("`{t}`");
    }
    if r.strike {
        t = format!("~~{t}~~");
    }
    if r.underline {
        t = format!("++{t}++");
    }
    if r.italic {
        t = format!("_{t}_");
    }
    if r.bold {
        t = format!("**{t}**");
    }
    match &r.href {
        // Read back, an address ends at a plain space: one inside it is written as the web does.
        // Any other space (a no-break one) is the address's own and is left as it is.
        Some(h) if *h != r.text => format!(
            "[{t}]({})",
            h.replace(|c: char| c.is_ascii_whitespace(), "%20")
        ),
        _ => t,
    }
}

fn tagged(r: &Run) -> String {
    let safe = |t: &str| {
        t.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
    };
    let mut t = safe(&r.text).replace('\n', "<br>");
    for (on, tag) in [
        (r.code, "code"),
        (r.strike, "s"),
        (r.underline, "u"),
        (r.italic, "i"),
        (r.bold, "b"),
    ] {
        if on {
            t = format!("<{tag}>{t}</{tag}>");
        }
    }
    match &r.href {
        Some(h) => format!("<a href=\"{}\">{t}</a>", safe(h)),
        None => t,
    }
}

const KNOWN: [&str; 34] = [
    "p",
    "br",
    "b",
    "strong",
    "i",
    "em",
    "u",
    "a",
    "ul",
    "ol",
    "li",
    "span",
    "div",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "pre",
    "code",
    "s",
    "strike",
    "del",
    "html-blob",
    "font",
    "script",
    "style",
    "img",
    "table",
    "tr",
    "td",
    "th",
];

fn looks_like_html(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    KNOWN.iter().any(|t| {
        [
            format!("<{t}>"),
            format!("<{t} "),
            format!("<{t}/"),
            format!("</{t}>"),
        ]
        .iter()
        .any(|open| lower.contains(open.as_str()))
    })
}

/// Tags that begin a line of their own: HTML a provider's editor wrote has these where its lines end.
const BREAKS: [&str; 17] = [
    "br",
    "p",
    "div",
    "ul",
    "ol",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "pre",
    "table",
    "html-blob",
    "span",
];

/// Text somebody typed with a tag or two in it (`<b>bold</b>`): it has line ends and no tag
/// that makes one, which a provider's HTML never has. Its lines are kept and it is read as
/// markdown, the tags as the marks they mean.
fn typed_with_tags(text: &str) -> bool {
    if !text.trim().contains('\n') || !looks_like_html(text) {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    !BREAKS.iter().any(|t| {
        [format!("<{t}>"), format!("<{t} "), format!("<{t}/")]
            .iter()
            .any(|open| lower.contains(open.as_str()))
    })
}

/// Typed text with its tags written as markdown's marks; a tag with no mark is left out.
fn tags_as_marks(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    let mut href: Option<String> = None;
    while let Some(at) = rest.find('<') {
        let Some(end) = rest[at..].find('>').filter(|_| {
            rest[at + 1..]
                .chars()
                .next()
                .is_some_and(|c| c == '/' || c.is_ascii_alphabetic())
        }) else {
            out.push_str(&rest[..=at]);
            rest = &rest[at + 1..];
            continue;
        };
        out.push_str(&rest[..at]);
        let tag = &rest[at + 1..at + end];
        let closing = tag.starts_with('/');
        let name: String = tag
            .trim_start_matches('/')
            .chars()
            .take_while(char::is_ascii_alphanumeric)
            .collect::<String>()
            .to_ascii_lowercase();
        match name.as_str() {
            "b" | "strong" => out.push_str("**"),
            "i" | "em" => out.push('_'),
            "u" => out.push_str("++"),
            "s" | "strike" | "del" => out.push_str("~~"),
            "code" => out.push('`'),
            "a" if !closing => {
                href = attribute(tag, "href");
                if href.is_some() {
                    out.push('[');
                }
            }
            "a" => {
                if let Some(h) = href.take() {
                    out.push_str(&format!("]({h})"));
                }
            }
            _ => {}
        }
        rest = &rest[at + end + 1..];
    }
    out.push_str(rest);
    out
}

/// A link a click may open: nothing that can run in the window.
fn safe(href: &str) -> Option<String> {
    let href = href.trim();
    let lower = href.to_ascii_lowercase();
    (["http://", "https://", "mailto:"]
        .iter()
        .any(|s| lower.starts_with(s))
        && !href.chars().any(char::is_control))
    .then(|| href.to_string())
}

fn trim(runs: &mut Vec<Run>) {
    while let Some(first) = runs.first_mut() {
        first.text = first.text.trim_start().to_string();
        if !first.text.is_empty() {
            break;
        }
        runs.remove(0);
    }
    while let Some(last) = runs.last_mut() {
        last.text = last.text.trim_end().to_string();
        if !last.text.is_empty() {
            break;
        }
        runs.pop();
    }
}

fn entity(name: &str) -> Option<char> {
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => ' ',
        _ if name.starts_with('#') => {
            let code = &name[1..];
            let n = match code.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => code.parse().ok()?,
            };
            char::from_u32(n).filter(|c| !c.is_control() || *c == '\n')?
        }
        _ => {
            // The letters and signs of western Europe in the order Unicode has them from
            // U+00A1, then the punctuation Google's editor writes by name.
            const LATIN: &str = "iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
            const OTHER: [(&str, char); 22] = [
                ("ndash", '\u{2013}'),
                ("mdash", '\u{2014}'),
                ("lsquo", '\u{2018}'),
                ("rsquo", '\u{2019}'),
                ("sbquo", '\u{201a}'),
                ("ldquo", '\u{201c}'),
                ("rdquo", '\u{201d}'),
                ("bdquo", '\u{201e}'),
                ("dagger", '\u{2020}'),
                ("bull", '\u{2022}'),
                ("hellip", '\u{2026}'),
                ("permil", '\u{2030}'),
                ("lsaquo", '\u{2039}'),
                ("rsaquo", '\u{203a}'),
                ("euro", '\u{20ac}'),
                ("trade", '\u{2122}'),
                ("larr", '\u{2190}'),
                ("rarr", '\u{2192}'),
                ("minus", '\u{2212}'),
                ("le", '\u{2264}'),
                ("ge", '\u{2265}'),
                ("ne", '\u{2260}'),
            ];
            match LATIN.split(' ').position(|n| n == name) {
                Some(at) => char::from_u32(0xa1 + u32::try_from(at).ok()?)?,
                None => OTHER.iter().find(|(n, _)| *n == name)?.1,
            }
        }
    })
}

fn decode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let end = rest[1..].find(';').filter(|n| *n <= 10);
        match end.and_then(|n| entity(&rest[1..=n]).map(|c| (c, n))) {
            Some((c, n)) => {
                out.push(c);
                rest = &rest[n + 2..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// What is being written while the text is walked: the blocks so far, and the marks in force.
#[derive(Default)]
struct Writer {
    /// A table's cell began in the open block: its words are set apart from the ones before.
    cell: bool,
    blocks: Vec<Block>,
    open: bool,
    mark: Run,
}

impl Writer {
    fn start(&mut self, kind: &'static str, depth: u8, number: u32) {
        self.blocks.push(Block {
            kind,
            depth,
            number,
            runs: Vec::new(),
        });
        self.open = true;
    }
    fn end(&mut self) {
        self.open = false;
        self.cell = false;
    }
    fn text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        // The mark between two cells is written with the next cell's first words: a cell that
        // says nothing, or starts a paragraph of its own, leaves none hanging.
        if self.open && std::mem::take(&mut self.cell) {
            if text.trim().is_empty() {
                self.cell = true;
                return;
            }
            // The mark is nobody's words: it is no part of the link or the bold the cell opens with.
            let mark = std::mem::take(&mut self.mark);
            // The cell before ends at its last word, as it does when read by itself: a space
            // before a picture there is not part of what it says.
            if let Some(block) = self.blocks.last_mut() {
                while let Some(last) = block.runs.last_mut() {
                    last.text.truncate(last.text.trim_end().len());
                    if !last.text.is_empty() {
                        break;
                    }
                    block.runs.pop();
                }
            }
            self.text(" | ");
            self.mark = mark;
            // A cell's words start at its first word, as they do when the cell is read by itself.
            return self.text(text.trim_start());
        }
        if !self.open {
            if text.trim().is_empty() {
                return;
            }
            self.start("paragraph", 0, 0);
        }
        let runs = &mut self.blocks.last_mut().expect("a block is open").runs;
        let run = Run {
            text: text.to_string(),
            ..self.mark.clone()
        };
        match runs.last_mut() {
            Some(last)
                if Run {
                    text: String::new(),
                    ..last.clone()
                } == Run {
                    text: String::new(),
                    ..run.clone()
                } =>
            {
                last.text.push_str(text)
            }
            _ => runs.push(run),
        }
    }
    /// Words with their bare web addresses made into links.
    fn words(&mut self, text: &str) {
        if self.mark.href.is_some() || self.mark.code {
            return self.text(text);
        }
        let mut rest = text;
        while let Some(at) = ["https://", "http://"]
            .iter()
            .filter_map(|s| rest.find(s))
            .min()
        {
            self.text(&rest[..at]);
            let tail = &rest[at..];
            let mut end = tail
                .find(|c: char| c.is_whitespace() || "<>\"".contains(c))
                .unwrap_or(tail.len());
            while end > 0 && ".,;:!?)]'".contains(tail[..end].chars().next_back().unwrap_or(' ')) {
                end -= 1;
            }
            self.mark.href = safe(&tail[..end]);
            self.text(&tail[..end]);
            self.mark.href = None;
            rest = &tail[end..];
        }
        self.text(rest);
    }
}

/// Tags whose words are not the description's: dropped whole.
const SKIPPED: [&str; 10] = [
    "script", "style", "head", "title", "iframe", "object", "noscript", "template", "svg",
    "textarea",
];

fn html(source: &str) -> Vec<Block> {
    let mut w = Writer::default();
    // Open lists: the next number of a numbered one, 0 for bullets.
    let mut lists: Vec<u32> = Vec::new();
    let mut pre = 0;
    let mut rest = source;
    while !rest.is_empty() {
        let Some(at) = rest.find('<') else {
            flow(&mut w, rest, pre > 0);
            break;
        };
        flow(&mut w, &rest[..at], pre > 0);
        rest = &rest[at..];
        if let Some(after) = rest.strip_prefix("<!--") {
            rest = after.find("-->").map_or("", |n| &after[n + 3..]);
            continue;
        }
        let Some(end) = tag_end(rest) else {
            // A "<" that opens nothing is a word.
            flow(&mut w, rest, pre > 0);
            break;
        };
        let tag = &rest[1..end];
        let closing = tag.starts_with('/');
        let body = tag.trim_start_matches('/');
        let name = body
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            flow(&mut w, "<", pre > 0);
            rest = &rest[1..];
            continue;
        }
        rest = &rest[end + 1..];
        if SKIPPED.contains(&name.as_str()) {
            if !closing {
                let lower = rest.to_ascii_lowercase();
                rest = lower.find(&format!("</{name}")).map_or("", |n| {
                    let tail = &rest[n..];
                    tail.find('>').map_or("", |m| &tail[m + 1..])
                });
            }
            continue;
        }
        match name.as_str() {
            "br" => w.text("\n"),
            "b" | "strong" => w.mark.bold = !closing,
            "i" | "em" => w.mark.italic = !closing,
            "u" => w.mark.underline = !closing,
            "s" | "strike" | "del" => w.mark.strike = !closing,
            "code" => w.mark.code = !closing,
            "a" => {
                w.mark.href = if closing {
                    None
                } else {
                    attribute(body, "href").and_then(|h| safe(&h))
                }
            }
            "ul" | "ol" => {
                w.end();
                if closing {
                    lists.pop();
                } else {
                    lists.push(u32::from(name == "ol"));
                }
            }
            "li" => {
                w.end();
                if !closing {
                    let depth = lists.len().saturating_sub(1).min(5) as u8;
                    match lists.last_mut() {
                        Some(n) if *n > 0 => {
                            w.start("number", depth, *n);
                            *n += 1;
                        }
                        _ => w.start("bullet", depth, 0),
                    }
                }
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                w.end();
                if !closing {
                    w.start("heading", 0, name[1..].parse().unwrap_or(3));
                }
            }
            "blockquote" => {
                w.end();
                if !closing {
                    w.start("quote", 0, 0);
                }
            }
            "pre" => {
                w.end();
                pre = if closing { 0 } else { 1 };
                if !closing {
                    w.start("pre", 0, 0);
                }
            }
            // A table reads a row to a line, its cells set apart.
            "td" | "th" => {
                if !closing && w.open && w.blocks.last().is_some_and(|b| !b.runs.is_empty()) {
                    w.cell = true;
                }
            }
            "p" | "div" | "tr" | "table" | "hr" | "section" | "article" => w.end(),
            // Anything else (span, font, img, …) adds nothing of its own; its words stay.
            _ => {}
        }
    }
    w.blocks
}

/// Where a tag closes: the first ">" that is not inside a quoted value (`href="a>b"`).
fn tag_end(tag: &str) -> Option<usize> {
    let mut quote = None;
    for (at, c) in tag.char_indices() {
        match (quote, c) {
            (None, '>') => return Some(at),
            (None, '"' | '\'') if tag[..at].ends_with('=') => quote = Some(c),
            (Some(q), c) if q == c => quote = None,
            _ => {}
        }
    }
    // A quote left open: the tag ends where it would have without quotes.
    tag.find('>')
}

/// The words between tags: runs of spaces and line ends are one space, as HTML reads them.
fn flow(w: &mut Writer, text: &str, pre: bool) {
    let text = decode(text);
    if pre {
        return w.text(&text);
    }
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let space = c.is_whitespace() && c != '\u{a0}';
        if !(space && out.ends_with(' ')) {
            out.push(if space { ' ' } else { c });
        }
    }
    w.words(&out);
}

fn attribute(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    loop {
        let at = from + lower[from..].find(name)?;
        from = at + name.len();
        if !lower[..at].ends_with(|c: char| c.is_whitespace()) {
            continue;
        }
        let value = tag[from..].trim_start().strip_prefix('=')?.trim_start();
        let value = match value.chars().next()? {
            q @ ('"' | '\'') => value[1..].split(q).next()?,
            _ => value
                .split(|c: char| c.is_whitespace() || c == '>')
                .next()?,
        };
        return Some(decode(value));
    }
}

fn markdown(source: &str) -> Vec<Block> {
    let mut w = Writer::default();
    let mut fenced = false;
    for line in source.lines() {
        let bare = line.trim_start();
        if bare.starts_with("```") {
            fenced = !fenced;
            w.end();
            if fenced {
                w.start("pre", 0, 0);
            }
            continue;
        }
        if fenced {
            w.text(line);
            w.text("\n");
            continue;
        }
        if bare.is_empty() {
            w.end();
            continue;
        }
        // "\1. words" are words, not the first item of a list.
        let literal = bare
            .strip_prefix('\\')
            .filter(|r| r.starts_with(|c: char| c.is_ascii_digit() || c == '•'));
        let depth = ((line.len() - bare.len()) / 2).min(5) as u8;
        let hashes = bare.chars().take_while(|c| *c == '#').count();
        let numbered = bare.split_once(['.', ')']).filter(|(n, rest)| {
            !n.is_empty()
                && n.len() <= 4
                && n.chars().all(|c| c.is_ascii_digit())
                && rest.starts_with(' ')
        });
        if let Some(words) = literal {
            let again = w.open && w.blocks.last().is_some_and(|b| b.kind == "paragraph");
            if again {
                w.text("\n");
            } else {
                w.start("paragraph", 0, 0);
            }
            inline(&mut w, words);
        } else if (1..=6).contains(&hashes) && bare[hashes..].starts_with(' ') {
            w.start("heading", 0, hashes as u32);
            inline(&mut w, bare[hashes..].trim());
            w.end();
        } else if let Some(item) = ["- ", "* ", "+ ", "• "]
            .iter()
            .find_map(|m| bare.strip_prefix(m))
        {
            w.start("bullet", depth, 0);
            inline(&mut w, item);
            w.end();
        } else if let Some((n, item)) = numbered {
            w.start("number", depth, n.parse().unwrap_or(1).max(1));
            inline(&mut w, item.trim_start());
            w.end();
        } else if let Some(quote) = bare.strip_prefix('>') {
            let again = w.open && w.blocks.last().is_some_and(|b| b.kind == "quote");
            if again {
                w.text("\n");
            } else {
                w.start("quote", 0, 0);
            }
            inline(&mut w, quote.trim_start());
        } else {
            // A line end inside a paragraph is kept: plain-text notes are written in lines.
            let again = w.open && w.blocks.last().is_some_and(|b| b.kind == "paragraph");
            if again {
                w.text("\n");
            } else {
                w.start("paragraph", 0, 0);
            }
            inline(&mut w, bare);
        }
    }
    w.blocks
}

/// One line's marks: `**bold**`, `*italic*`, `_italic_`, `++underlined++`, `~~struck~~`, `` `code` ``, `[words](address)`.
/// A mark with no partner on the line is a plain character.
fn inline(w: &mut Writer, line: &str) {
    let mut rest = line;
    let mut plain = String::new();
    while let Some(c) = rest.chars().next() {
        let before = plain.chars().next_back();
        if c == '\\' {
            // A backslash before a mark: the mark is a plain character.
            if let Some(next) = rest[1..]
                .chars()
                .next()
                .filter(|n| n.is_ascii_punctuation())
            {
                plain.push(next);
                rest = &rest[1 + next.len_utf8()..];
                continue;
            }
        }
        let hit = if c == '`' {
            rest[1..].find('`').map(|n| (1, n, 1, "code"))
        } else if let Some(inner) = rest.strip_prefix("**") {
            inner
                .find("**")
                .filter(|n| *n > 0)
                .map(|n| (2, n, 2, "bold"))
        } else if let Some(inner) = rest.strip_prefix("++") {
            inner
                .find("++")
                .filter(|n| *n > 0)
                .map(|n| (2, n, 2, "underline"))
        } else if let Some(inner) = rest.strip_prefix("~~") {
            inner
                .find("~~")
                .filter(|n| *n > 0)
                .map(|n| (2, n, 2, "strike"))
        } else if (c == '*' || c == '_') && !before.is_some_and(char::is_alphanumeric) {
            rest[1..]
                .find(c)
                .filter(|n| {
                    *n > 0
                        && !rest[1..].starts_with(' ')
                        && !rest[1 + n + 1..].starts_with(char::is_alphanumeric)
                })
                .map(|n| (1, n, 1, "italic"))
        } else if c == '[' {
            rest.find("](").and_then(|mid| {
                // The address ends at the ")" that closes it: one inside it has its own "(".
                // An address has no space in it; one whose brackets do not pair ends at the
                // first ")".
                // Spaces between the brackets and the address are not the address's.
                let lead = rest.len() - mid - 2 - rest[mid + 2..].trim_start().len();
                let tail = &rest[mid + 2 + lead..];
                let mut depth = 0;
                let paired = tail.find(|c: char| {
                    depth += i32::from(c == '(') - i32::from(c == ')');
                    depth < 0 || c.is_ascii_whitespace()
                });
                let closed = |n: usize| {
                    let after = tail[n..].trim_start();
                    after.starts_with(')').then(|| tail.len() - after.len())
                };
                let end = mid
                    + 2
                    + lead
                    + paired.and_then(closed).or_else(|| {
                        tail.find(')')
                            .filter(|n| !tail[..*n].contains(|c: char| c.is_ascii_whitespace()))
                    })?;
                (mid > 1 && !rest[1..mid].contains('[')).then_some((
                    1,
                    mid - 1,
                    end + 1 - mid,
                    "link",
                ))
            })
        } else {
            None
        };
        let Some((open, len, close, kind)) = hit else {
            plain.push(c);
            rest = &rest[c.len_utf8()..];
            continue;
        };
        w.words(&std::mem::take(&mut plain));
        let inner = &rest[open..open + len];
        let was = w.mark.clone();
        match kind {
            "code" => w.mark.code = true,
            "bold" => w.mark.bold = true,
            "strike" => w.mark.strike = true,
            "underline" => w.mark.underline = true,
            "italic" => w.mark.italic = true,
            _ => w.mark.href = safe(&rest[open + len + 2..open + len + close - 1]),
        }
        if kind == "code" || kind == "link" {
            w.text(inner);
        } else {
            inline(w, inner);
        }
        w.mark = was;
        rest = &rest[open + len + close..];
    }
    w.words(&plain);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(was: &str, typed: &str) -> String {
        super::kept(was, typed).expect("the change is taken")
    }
    fn said(blocks: &[Block]) -> String {
        blocks
            .iter()
            .map(|b| {
                format!(
                    "{}:{}",
                    b.kind,
                    b.runs.iter().map(|r| r.text.as_str()).collect::<String>()
                )
            })
            .collect::<Vec<_>>()
            .join("|")
    }

    #[test]
    fn typed_lines_with_a_tag_keep_their_lines_and_marks() {
        let typed = "First **markdown** line\nSecond <b>bold</b> line\n- item one";
        let blocks = rich(typed);
        // The two lines are one paragraph with its line end kept; the list item is its own block.
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0].runs.iter().any(|r| r.text.contains('\n')));
        for word in ["markdown", "bold"] {
            assert!(blocks[0].runs.iter().any(|r| r.bold && r.text == word));
        }
        assert_eq!(source(typed), typed);
        assert_eq!(kept(typed, "changed"), "changed");
        // A provider's HTML is still HTML, however its source is wrapped.
        assert_eq!(rich("<p>one\ntwo</p>").len(), 1);
    }

    #[test]
    fn google_html_becomes_blocks() {
        let b = rich("<p>Hi <b>team</b>,</p><ul><li>Agenda &amp; goals</li><li><a href=\"https://example.com/doc\">Doc</a></li></ul>See<br>you");
        assert_eq!(
            said(&b),
            "paragraph:Hi team,|bullet:Agenda & goals|bullet:Doc|paragraph:See\nyou"
        );
        assert!(b[0].runs[1].bold);
        assert_eq!(
            b[2].runs[0].href.as_deref(),
            Some("https://example.com/doc")
        );
    }

    #[test]
    fn nothing_that_runs_survives() {
        let b = rich("<p onclick=\"x()\">Safe</p><script>alert(1)</script><style>p{}</style><img src=\"https://evil.test/a.png\" onerror=\"alert(2)\"><a href=\"javascript:alert(3)\">click</a><iframe src=\"https://evil.test\"></iframe><a href=\" JaVaScRiPt:alert(4)\">two</a><a href=\"data:text/html,x\">three</a>");
        let json = serde_json::to_string(&b).unwrap();
        assert_eq!(said(&b), "paragraph:Safe|paragraph:clicktwothree");
        for bad in [
            "alert",
            "evil",
            "javascript",
            "onerror",
            "onclick",
            "data:",
            "href",
        ] {
            assert!(!json.to_lowercase().contains(bad), "{bad} in {json}");
        }
    }

    #[test]
    fn an_address_keeps_its_spaces() {
        // Spaces around a Markdown address are not part of it: it is still a link.
        let padded = rich("[mail]( mailto:a@b.test ) and [doc](https://e.test/d)");
        let hrefs = |blocks: &[Block]| -> Vec<Option<String>> {
            blocks[0].runs.iter().map(|r| r.href.clone()).collect()
        };
        assert_eq!(
            hrefs(&padded),
            [
                Some("mailto:a@b.test".to_string()),
                None,
                Some("https://e.test/d".to_string())
            ]
        );
        // One that never closes still does not take the next link's address.
        assert_eq!(
            hrefs(&rich("[a]( b [doc](https://e.test/d)")),
            [None, Some("https://e.test/d".to_string())]
        );
        // A no-break space in an address is the address's own: an edit beside it leaves it be.
        let wide = "<p>See <a href=\"https://e.test/a\u{a0}b\">Doc</a> now</p>";
        assert_eq!(
            kept(wide, &source(wide).replace("now", "soon")),
            "<p>See <a href=\"https://e.test/a\u{a0}b\">Doc</a> soon</p>"
        );
    }

    #[test]
    fn html_is_edited_as_markdown_and_kept_as_html() {
        let was = "<p>Hi <b>team</b>,</p><ul><li>Agenda &amp; goals</li><li><a href=\"https://example.com/doc\">Doc</a></li></ul>";
        let shown = source(was);
        assert_eq!(
            shown,
            "Hi **team**,\n\n- Agenda & goals\n- [Doc](https://example.com/doc)"
        );
        // Opened and left alone: not one byte differs, so nothing is sent.
        assert_eq!(kept(was, &shown), was);
        // An address with a space in it is still a link once its paragraph is edited.
        let spaced = "<p>See <a href=\"https://e.test/a b\">Doc</a> now</p>";
        assert_eq!(
            kept(spaced, &source(spaced).replace("now", "soon")),
            "<p>See <a href=\"https://e.test/a%20b\">Doc</a> soon</p>"
        );
        assert_eq!(
            kept(was, &format!("{shown}\n- 1 < 2")),
            "<p>Hi <b>team</b>,</p><ul><li>Agenda &amp; goals</li><li><a href=\"https://example.com/doc\">Doc</a></li><li>1 &lt; 2</li></ul>"
        );
        assert_eq!(kept("plain", "**typed**"), "**typed**");
        // One word changed in one piece: every other piece keeps its HTML, byte for byte.
        let was = "<h1>Plan</h1><p>Hi <u>all</u>, <font color=\"red\">red</font></p><ul><li>a<ul><li>b</li></ul></li></ul><ol><li>c</li></ol><p>[a](b) and *x* &lt;script&gt;alert(1)&lt;/script&gt;</p><table><tr><td>Owner</td><td>Ana</td></tr></table>";
        let shown = source(was);
        assert_eq!(
            shown,
            "# Plan\n\nHi ++all++, red\n\n- a\n  - b\n\n1. c\n\n\\[a\\](b) and \\*x\\* <script>alert(1)</script>\n\nOwner | Ana"
        );
        assert_eq!(kept(was, &shown), was);
        assert_eq!(
            kept(was, &shown.replace("1. c", "1. cc")),
            was.replace("<li>c</li>", "<li>cc</li>")
        );
        // Letters and signs written by name read as themselves; untouched, the names stay.
        let named = "<p>Caf&eacute;&nbsp;&#8211; d&#xE9;j&agrave; &ldquo;vu&rdquo; &hellip; &euro;5 &unknown; R&D</p><p>x</p>";
        assert_eq!(source(named), "Caf\u{e9} \u{2013} d\u{e9}j\u{e0} \u{201c}vu\u{201d} \u{2026} \u{20ac}5 &unknown; R&D\n\nx");
        assert_eq!(kept(named, &source(named)), named);
        assert_eq!(
            kept(named, &source(named).replace("\n\nx", "\n\ny")),
            named.replace("<p>x</p>", "<p>y</p>")
        );
        // A word changed in one cell: the table stays a table and every other cell its bytes.
        let table = "<p>Top</p><table border=\"1\"><tr><th style=\"x\">Owner</th><td><p>Ana &amp; <b>Bo</b></p><p>Second</p></td></tr><tr><td>When</td><td><font color=\"red\">Mon</font></td></tr></table><p>End</p>";
        let seen = source(table);
        assert_eq!(
            seen,
            "Top\n\nOwner\n\nAna & **Bo**\n\nSecond\n\nWhen | Mon\n\nEnd"
        );
        assert_eq!(kept(table, &seen), table);
        assert_eq!(
            kept(table, &seen.replace("Second", "Second line")),
            table.replace("<p>Second</p>", "<p>Second line</p>")
        );
        assert_eq!(
            kept(table, &seen.replace("When", "Day").replace("Owner", "Who")),
            table.replace(">When<", ">Day<").replace(">Owner<", ">Who<")
        );
        // Two cells changed with others between them: the ones between keep their bytes too,
        // a picture, a link's attributes and a colour included.
        let wide = "<table><tr><td>One</td><td><a href=\"https://e.test/d\" target=\"_blank\"><img src=\"https://e.test/i.png\" width=\"16\"> Doc</a></td><td><font color=\"red\">Mid</font></td><td>Four</td></tr></table>";
        let seen = source(wide);
        assert_eq!(
            kept(wide, &seen.replace("One", "1").replace("Four", "4")),
            wide.replace(">One<", ">1<").replace(">Four<", ">4<")
        );
        // One cell changed in a table with a cell whose words end in a space before a picture:
        // the table stays a table and the picture stays.
        let pic = "<table><tr><td>A1x</td><td><a href=\"https://e.test/spec\">spec link</a></td><td>C1</td></tr><tr><td>A2</td><td><b>B2</b> &amp; café <img src=\"https://e.test/i.png\"></td><td>C2</td></tr></table>";
        assert_eq!(
            kept(pic, &source(pic).replace("C2", "C2y")),
            pic.replace(">C2<", ">C2y<")
        );
        // A table whose cells cannot be told apart in what was typed is not sent as lines of words.
        assert!(super::kept(pic, &source(pic).replace(" | C1", "")).is_err());
        // What cannot be shown as text is carried through or the change is refused, never lost.
        let between = "<p>One</p><table><tr><td><img src=\"https://e.test/i.png\"></td></tr></table><p>Two</p>";
        assert_eq!(
            kept(between, "One x\n\nTwo y"),
            between.replace("One", "One x").replace("Two", "Two y")
        );
        assert!(super::kept(between, "One Two").is_err());
        let inside = "<p>One <img src=\"https://e.test/i.png\"> more</p>";
        assert!(super::kept(inside, "One x more").is_err());
        assert_eq!(kept(inside, ""), "");
        // A fenced block of code with a blank line in it, put in place of two paragraphs, stays one block of code; with a picture between them it is refused.
        let fenced = "```\nlet a = 1;\n\nlet *b* = _2_;\n```";
        assert_eq!(
            kept("<p>One</p><p>Two</p>", fenced),
            "<pre>let a = 1;<br><br>let *b* = _2_;</pre>"
        );
        assert_eq!(
            kept("<p>One</p><p>Two</p>", &format!("{fenced}\n\nTwo")),
            "<pre>let a = 1;<br><br>let *b* = _2_;</pre><p>Two</p>"
        );
        assert!(super::kept(between, fenced).is_err());
        // Paragraphs are paired by where they stand, never by their words. Two made one block of code and a later one
        // changed, with a coloured one between them that may not have been touched: refused, not guessed at. One step at a time, it is kept.
        let coloured =
            "<p>One</p><p>Two</p><p><span style=\"color: #ff0000\">Three</span></p><p>Four</p>";
        assert!(super::kept(coloured, &format!("{fenced}\n\nThree\n\nFour x")).is_err());
        assert_eq!(
            kept(coloured, &format!("{fenced}\n\nThree\n\nFour")),
            "<pre>let a = 1;<br><br>let *b* = _2_;</pre><p><span style=\"color: #ff0000\">Three</span></p><p>Four</p>"
        );
        // Two that read the same and look different: the one changed is told by where it stands; when that cannot be told, it is refused.
        let twins = "<p>Intro</p><p><span style=\"color: #ff0000\">Same</span></p><p><span style=\"color: #0000ff\">Same</span></p><p>End</p>";
        assert_eq!(
            kept(twins, "Intro x\n\nSame\n\nSame y\n\nEnd z"),
            "<p>Intro x</p><p><span style=\"color: #ff0000\">Same</span></p><p>Same y</p><p>End z</p>"
        );
        assert!(super::kept(twins, "Intro\n\nSame\n\nEnd").is_err());
        // Every piece written anew still reads the same.
        let all = kept(was, &format!("{shown}\n\nmore"));
        assert_eq!(all, format!("{was}<p>more</p>"));
        let anew = written(&shown);
        assert_eq!(
            anew,
            "<h1>Plan</h1><p>Hi <u>all</u>, red</p><ul><li>a<ul><li>b</li></ul></li></ul><ol><li>c</li></ol><p>[a](b) and *x* &lt;script&gt;alert(1)&lt;/script&gt;</p><p>Owner | Ana</p>"
        );
        assert_eq!(said(&rich("<table><tr><th>Owner</th><td>Ana</td></tr><tr><td>When</td><td>Mon</td></tr></table>")), "paragraph:Owner | Ana|paragraph:When | Mon");
        assert_eq!(rich(&anew), cleaned(markdown(&shown)));
        // A paragraph before a table that holds only a picture: the paragraph is changed, the table stays as it was.
        let pictured = "<p>Intro</p><table><tr><td><img src=\"https://e.test/i.png\"></td></tr></table><p>End</p>";
        assert_eq!(
            kept(pictured, &source(pictured).replace("Intro", "Intro more")),
            "<p>Intro more</p><table><tr><td><img src=\"https://e.test/i.png\"></td></tr></table><p>End</p>"
        );
    }

    #[test]
    fn a_quoted_bracket_does_not_end_a_tag() {
        let b = rich("<p>a <a href=\"data:text/html,<b>1\">x</a> <a href='https://e.test/?a>b'>y</a> z</p><a href=\"oops>w</a>");
        assert_eq!(said(&b), "paragraph:a x y z|paragraph:w");
        assert_eq!(b[0].runs[1].href.as_deref(), Some("https://e.test/?a>b"));
    }

    #[test]
    fn markdown_and_plain_text() {
        let b = rich("# Plan\nBring **slides** and _notes_\nsecond line\n\n- one\n- [two](https://example.com)\n1. first\nsnake_case_name and 2 * 3 * 4 stay, see https://lokus.ai/x.");
        assert_eq!(
            said(&b),
            "heading:Plan|paragraph:Bring slides and notes\nsecond line|bullet:one|bullet:two|number:first|paragraph:snake_case_name and 2 * 3 * 4 stay, see https://lokus.ai/x."
        );
        assert!(b[1].runs[1].bold && b[1].runs[3].italic);
        assert_eq!(b[5].runs[1].href.as_deref(), Some("https://lokus.ai/x"));
        // An address with brackets of its own is read whole.
        let b = rich("see [Foo](https://e.test/Foo_(bar)) (here)");
        assert_eq!(
            b[0].runs[1].href.as_deref(),
            Some("https://e.test/Foo_(bar)")
        );
        assert_eq!(said(&b), "paragraph:see Foo (here)");
        let b = rich("[Unb](https://e.test/a(b) four (five)");
        assert_eq!(b[0].runs[0].href.as_deref(), Some("https://e.test/a(b"));
        assert_eq!(said(&b), "paragraph:Unb four (five)");
        // One never closed does not take the next link's ")" for its own.
        let b = rich("[a](https://e.test/x and [b](https://e.test/y)");
        assert_eq!(said(&b), "paragraph:[a](https://e.test/x and b");
        assert_eq!(
            rich("a < b and c > d"),
            rich("a &lt; b and c > d".replace("&lt;", "<").as_str())
        );
        assert_eq!(said(&rich("a < b and c > d")), "paragraph:a < b and c > d");
    }
}
