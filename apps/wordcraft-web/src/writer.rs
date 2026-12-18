//! A second plain-text view of the hosted document. Only the WebOS adapter supplies
//! verified requests. The whole exchange runs between frames on the editor thread.
//! There is never a JS callback or yield with the writer's view installed.

#[cfg(test)]
#[path = "writer_tests.rs"]
mod tests;

use serde_json::{Value, json};
use wordcraft_doc::{Pos, StoryRef};
use wordcraft_engine::{Selection, Session};

#[derive(Default)]
pub(super) struct Writer {
    owner: String,
    document: u64,
    revision: u64,
    selection: Selection,
}

impl Writer {
    pub(super) fn owner(&self) -> &str {
        &self.owner
    }

    pub(super) fn point(&self) -> Pos {
        self.selection.focus.clone()
    }

    fn reset(&mut self, s: &Session) {
        self.document = s.document_id();
        self.revision = s.rev();
        self.selection = Selection::caret(s.doc.end_of(StoryRef::Body));
    }

    pub(super) fn apply(&mut self, s: &mut Session, request: &Value) -> Result<Value, &'static str> {
        let owner = request["owner"].as_str().filter(|name| !name.is_empty()).ok_or("missing writer")?;
        let action = request["action"].as_str().ok_or("missing action")?;
        if request["doc"] != s.document_id().to_string() {
            return Err("wrong document");
        }
        if action == "begin" {
            self.owner = owner.to_owned();
            self.reset(s);
        } else if owner != self.owner || self.document != s.document_id() {
            return Err("writer ended");
        }
        // Never apply an instruction prepared for an earlier revision, even if a
        // subsequent Undo produced identical text. Only a fresh read may proceed.
        let changed = action != "begin" && (s.rev() != self.revision || request["revision"] != s.rev().to_string());
        if changed {
            if self.revision != s.rev() {
                self.reset(s);
            }
            if action != "read-body" {
                return Ok(json!({"changed":true,"revision":s.rev().to_string()}));
            }
        }
        if matches!(action, "begin" | "check") {
            return Ok(json!({"revision":s.rev().to_string(),"selected":!self.selection.is_collapsed()}));
        }

        let before = self.selection.clone();
        let human = s.take_view();
        let mut user = human.selection().clone();
        s.set_selection(before.clone());
        let result = run(s, action, &request["args"]);
        // Always put the actual window back, including on rejected commands.
        let after = s.sel.clone();
        let pasted = s.rev() != self.revision && matches!(action, "insert" | "replace");
        if pasted {
            let (start, end) = before.ordered();
            shift(&mut user.anchor, &start, &end, &after.focus);
            shift(&mut user.focus, &start, &end, &after.focus);
        }
        s.put_view(human);
        if pasted {
            s.sel = Selection { anchor: s.doc.clamp(&user.anchor), focus: s.doc.clamp(&user.focus) };
        }
        if result.is_ok() {
            self.selection = after;
            self.revision = s.rev();
        }
        let data = result?;
        Ok(json!({"revision":s.rev().to_string(),"selected":!self.selection.is_collapsed(),"data":data,"refreshed":changed}))
    }
}

/// Rebase a human endpoint after an ordinary body paste. Offsets are UTF-8 bytes,
/// paths account for inserted paragraphs. Keep a coincident insertion point on
/// the near side so neither writer ends up typing into the other's text.
fn shift(pos: &mut Pos, start: &Pos, end: &Pos, next: &Pos) {
    if pos.story != StoryRef::Body || &*pos <= start || start.path != end.path || end.story != next.story {
        return;
    }
    if pos.path == end.path {
        if pos.off < end.off {
            *pos = start.clone();
        } else {
            pos.off = next.off.saturating_add(pos.off - end.off);
            pos.path = next.path.clone();
        }
    } else if let ([old], [new], Some(index)) = (end.path.0.as_slice(), next.path.0.as_slice(), pos.path.0.first_mut())
        && *index > *old
    {
        *index = new.saturating_add(*index - *old);
    }
}

fn run(s: &mut Session, action: &str, args: &Value) -> Result<Value, &'static str> {
    let selected = !s.sel.is_collapsed();
    let (id, params) = match action {
        "read-body" => ("document.text", json!({"story":"body"})),
        "read-selection" if selected => ("document.selection", json!({})),
        "start" => ("caret.docStart", json!({})),
        "end" => ("caret.docEnd", json!({})),
        "select" => {
            let range: Selection = serde_json::from_value(args["range"].clone()).map_err(|_| "invalid range")?;
            if range.anchor.story != StoryRef::Body
                || range.focus.story != StoryRef::Body
                || range.anchor.path != range.focus.path
                || range.anchor.path.0.len() != 1
                || range.is_collapsed()
                || range.anchor != s.doc.clamp(&range.anchor)
                || range.focus != s.doc.clamp(&range.focus)
            {
                return Err("invalid range");
            }
            ("select.range", args["range"].clone())
        }
        "insert" | "replace" if selected == (action == "replace") => {
            let text = args["text"].as_str().filter(|t| !t.trim().is_empty() && t.chars().count() <= 1200).ok_or("invalid text")?;
            ("edit.pasteText", json!({"text":text}))
        }
        "bold" | "italic" | "underline" if selected => {
            let key = match action {
                "bold" => "format.bold",
                "italic" => "format.italic",
                _ => "format.underline",
            };
            (key, json!({"value":args["enabled"].as_bool().ok_or("invalid format")?}))
        }
        "undo" => ("edit.undo", json!({})),
        "redo" => ("edit.redo", json!({})),
        _ => return Err("invalid writer action or selection"),
    };
    let old = s.rev();
    let result = s.run(id, &params).map_err(|_| "editor refused action")?;
    if matches!(action, "read-body" | "read-selection") {
        return Ok(json!({"text":result["text"]}));
    }
    if matches!(action, "undo" | "redo") {
        if s.rev() == old {
            return Err("history empty");
        }
        // History is shared. An undo record may contain the other writer's
        // selection, which must never become an implicit replacement target.
        s.set_selection(Selection::caret(s.doc.end_of(StoryRef::Body)));
    }
    if action == "select" && (args["text"] != s.selected_text() || s.sel.is_collapsed()) {
        return Err("selection changed");
    }
    Ok(Value::Null)
}
