//! A second plain-text view of the hosted document. Only the WebOS adapter supplies
//! verified requests. The whole exchange runs between frames on the editor thread.
//! There is never a JS callback or yield with the writer's view installed.

#[cfg(test)]
#[path = "writer_tests.rs"]
mod tests;

use serde_json::{Value, json};
use wordcraft_doc::{Pos, StoryRef};
use wordcraft_engine::{Selection, Session};
use wordcraft_mcp::{Backend, tools};
use wordcraft_ui_egui::writer_view::{SelectionCommand, WriterCursor};

#[derive(Default)]
pub(super) struct Writer {
    owner: String,
    document: u64,
    revision: u64,
    cursor: WriterCursor,
}

impl Writer {
    pub(super) fn owner(&self) -> &str {
        &self.owner
    }

    pub(super) fn point(&self) -> Pos {
        self.cursor.selection.focus.clone()
    }

    fn reset(&mut self, s: &Session) {
        self.document = s.document_id();
        self.revision = s.rev();
        self.cursor = WriterCursor::caret(s.doc.end_of(StoryRef::Body));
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
            return Ok(json!({"revision":s.rev().to_string(),"selected":!self.cursor.selection.is_collapsed()}));
        }

        let args = &request["args"];
        let data = if action == "mcp" {
            let name = args["name"].as_str().ok_or("missing tool")?;
            let mut target = LinkedDocument { s, writer: self, hit: request.get("hit") };
            tools::call_tool(&mut target, name, &args["arguments"]).to_value()
        } else {
            self.in_view(s, action, |s| run(s, action, args))?
        };
        Ok(json!({"revision":s.rev().to_string(),"selected":!self.cursor.selection.is_collapsed(),"data":data,"refreshed":changed}))
    }

    // Exchange views for each command, including each member of an MCP batch.
    // A keypress or layout pass must never observe the agent's active view.
    fn in_view<T, E>(&mut self, s: &mut Session, action: &str, f: impl FnOnce(&mut Session) -> Result<T, E>) -> Result<T, E> {
        let view = wordcraft_ui_egui::writer_view::WriterView::enter(s, &self.cursor);
        let result = f(s);
        let after = view.restore(s, action);
        if result.is_ok() {
            self.cursor = after;
            self.revision = s.rev();
        }
        result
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
        // A shared undo record may contain the other writer's
        // selection, which must never become an implicit replacement target.
        s.set_selection(Selection::caret(s.doc.end_of(StoryRef::Body)));
    }
    if action == "select" && (args["text"] != s.selected_text() || s.sel.is_collapsed()) {
        return Err("selection changed");
    }
    Ok(Value::Null)
}

/// The native tool registry translates tools to control methods. Only this
/// backend determines which methods can run inside a linked account document.
/// No arbitrary engine, clipboard, filesystem or window dispatch.
struct LinkedDocument<'a> {
    s: &'a mut Session,
    writer: &'a mut Writer,
    hit: Option<&'a Value>,
}

fn supported(id: &str) -> bool {
    SelectionCommand::from_id(id).is_some()
        || matches!(
            id,
            "text.insert"
                | "document.text"
                | "document.inspect"
                | "document.selection"
                | "format.bold"
                | "format.italic"
                | "format.underline"
                | "format.state"
                | "format.set"
                | "edit.undoHuman"
                | "edit.undo"
                | "edit.redo"
                | "insert.spreadsheet"
        )
}

impl LinkedDocument<'_> {
    fn execute(&mut self, id: &str, mut params: Value) -> Result<Value, String> {
        if !supported(id) || !params.is_object() {
            return Err("Command unavailable on the linked WordCraft cursor. Use list_commands.".into());
        }
        // The browser link grants access to the document body only.
        let in_body = |v: &Value| wordcraft_engine::cmd::parse_pos(v).is_some_and(|pos| pos.story == StoryRef::Body);
        match id {
            "caret.set" | "select.line" if params.get("pos").is_some_and(|pos| !in_body(pos)) => {
                return Err("Select a position in the document body.".into());
            }
            "select.range" | "select.column"
                if params.get("anchor").is_some_and(|v| !in_body(v)) || params.get("focus").is_some_and(|v| !in_body(v)) =>
            {
                return Err("Select a range in the document body.".into());
            }
            "select.dragUnit" if ["start", "end", "pos"].iter().any(|&k| !in_body(&params[k])) => {
                return Err("Select text in the document body.".into());
            }
            "caret.set" | "select.column" => params["story"] = json!("body"),
            _ => {}
        }
        SelectionCommand::validate(self.s, id, &params)?;
        let selected = !self.writer.cursor.selection.is_collapsed();
        if id.starts_with("format.") && id != "format.state" && !selected {
            return Err("Select the text to format on the agent cursor first.".into());
        }
        match id {
            "edit.undo" | "edit.redo" => {
                let action = if id == "edit.undo" { "undo" } else { "redo" };
                return self.writer.in_view(self.s, action, |s| run(s, action, &json!({}))).map_err(String::from);
            }
            "select.text" | "document.text" | "document.inspect" => params["story"] = json!("body"),
            "text.insert" => {
                let text = params["text"].as_str().ok_or("Missing text")?;
                if text.is_empty() || text.chars().count() > 1200 || text.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\n')) {
                    return Err("Use 1–1200 text characters per insertion.".into());
                }
                params = json!({"raw":true, "text":text, "paragraphs":params["paragraphs"]==true});
            }
            "insert.spreadsheet" if selected || self.writer.point().path.0.len() != 1 => {
                return Err("Place the agent cursor in a body paragraph before adding a table.".into());
            }
            _ => {}
        }
        self.writer.in_view(self.s, id, |s| s.run(id, &params).map_err(|e| e.to_string()))
    }
}

impl Backend for LinkedDocument<'_> {
    fn has_ui(&self) -> bool {
        true
    }
    fn describe(&self) -> String {
        "linked WordCraft document".into()
    }
    fn call(&mut self, method: &str, p: Value) -> Result<Value, String> {
        if wordcraft_mcp::doc_param(&p)?.is_some_and(|id| id != self.s.document_id()) {
            return Err("Wrong linked document.".into());
        }
        match method {
            "engine.commands" => {
                let mut descriptions = self.s.registry.describe();
                if let Some(items) = descriptions.as_array_mut() {
                    items.retain(|c| c["id"].as_str().is_some_and(supported));
                }
                Ok(descriptions)
            }
            "engine.execute" => self.execute(p["command"].as_str().unwrap_or_default(), p["params"].clone()),
            "document.inspect" => self.execute("document.inspect", json!({})),
            "ui.parity" => Ok(wordcraft_engine::catalog::parity(&self.s.registry)),
            "ui.render" => {
                if p["scale"].as_f64().is_none_or(|n| !(0.1..=2.0).contains(&n)) {
                    return Err("Choose a page scale between 0.1 and 2.".into());
                }
                wordcraft_mcp::render_page(self.s, &p)
            }
            "ui.click" => {
                if ["alt", "ctrl", "cmd", "command", "shift"].iter().any(|k| p[k] == true)
                    || p.get("button").is_some_and(|b| b != "left")
                    || p.get("count").is_some_and(|n| n != 1)
                {
                    return Err("Use a single left click on the body of the document.".into());
                }
                let pos: Pos = serde_json::from_value(self.hit.cloned().unwrap_or_default()).map_err(|_| "Click on a visible document page.")?;
                if pos.story != StoryRef::Body || self.s.doc.clamp(&pos) != pos {
                    return Err("Click in the document body.".into());
                }
                self.writer.cursor = WriterCursor::caret(pos);
                Ok(json!({"moved":true}))
            }
            "ui.key" => {
                let modifier = ["ctrl", "cmd", "command"].iter().any(|k| p[k] == true);
                let key = p["key"].as_str().unwrap_or_default().to_ascii_lowercase();
                if p["alt"] == true {
                    return Err("No application shortcuts.".into());
                }
                let id = match (modifier, p["shift"] == true, key.as_str()) {
                    (true, false, "home") => "caret.docStart",
                    (true, false, "end") => "caret.docEnd",
                    (true, false, "z") => "edit.undo",
                    (true, true, "z") | (true, false, "y") => "edit.redo",
                    (true, false, "b") => "format.bold",
                    (true, false, "i") => "format.italic",
                    (true, false, "u") => "format.underline",
                    (false, false, "enter" | "return") => return self.execute("text.insert", json!({"text":"\n","paragraphs":true})),
                    _ => return Err("Unsupported shortcut on the agent cursor.".into()),
                };
                self.execute(id, json!({}))
            }
            _ => Err("This control method requires the WordCraft desktop or WebOS Files.".into()),
        }
    }
}
