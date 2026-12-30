//! A synchronous exchange of the visible view and an independent writer.
//! Restore before returning to the UI, including on a refused command.
use wordcraft_doc::{Pos, StoryRef};
use wordcraft_engine::{Selection, Session, WindowView};

/// Cursor commands must run with the independent writer installed on both hosts.
/// In particular a position and the subsequent paragraph operation must never
/// alternate between the writer and the person typing in the editor.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SelectionCommand {
    Position,
    Paragraph,
}

impl SelectionCommand {
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "caret.set" | "caret.docStart" | "caret.docEnd" | "select.text" | "select.range" | "select.all" => Some(Self::Position),
            "para.style" | "para.align" | "para.alignLeft" | "para.alignCenter" | "para.alignRight" | "para.justify" | "para.distribute"
            | "para.numbering" | "para.bullets" | "para.listLevel" => Some(Self::Paragraph),
            _ => None,
        }
    }

    /// An invalid explicit position must not be clamped onto a different paragraph.
    /// Coordinates and text searches are resolved by the shared engine itself.
    pub fn validate(s: &Session, id: &str, params: &serde_json::Value) -> Result<(), &'static str> {
        let valid = |v: &serde_json::Value| wordcraft_engine::cmd::parse_pos(v).is_some_and(|pos| s.doc.clamp(&pos) == pos);
        let ok = match id {
            "caret.set" => params.get("pos").is_none_or(valid),
            "select.range" => valid(&params["anchor"]) && valid(&params["focus"]),
            _ => true,
        };
        if ok { Ok(()) } else { Err("Position outside the document. Inspect the document and reselect the text.") }
    }
}

#[must_use]
pub struct WriterView {
    human: WindowView,
    before: Selection,
    revision: u64,
}

impl WriterView {
    pub fn enter(s: &mut Session, selection: &Selection) -> Self {
        s.history_writer(true);
        let view = Self { human: s.take_view(), before: selection.clone(), revision: s.rev() };
        s.set_selection(selection.clone());
        view
    }

    pub fn restore(self, s: &mut Session, action: &str) -> Selection {
        let mut user = self.human.selection().clone();
        let after = s.sel.clone();
        let pasted = s.rev() != self.revision
            && matches!(action, "insert" | "replace" | "text.insert" | "text.newParagraph" | "insert.spreadsheet" | "edit.pasteText");
        if pasted {
            let (start, end) = self.before.ordered();
            // Text on the right continues after a new table, not in its first cell.
            let next = if action == "insert.spreadsheet" {
                Pos::body(after.focus.path.0.first().copied().unwrap_or_default() as usize + 1, 0)
            } else {
                after.focus.clone()
            };
            shift(&mut user.anchor, &start, &end, &next);
            shift(&mut user.focus, &start, &end, &next);
        }
        s.put_view(self.human);
        s.history_writer(false);
        if pasted {
            s.sel = Selection { anchor: s.doc.clamp(&user.anchor), focus: s.doc.clamp(&user.focus) };
        }
        after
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
