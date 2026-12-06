use craft::ui::runtime::commands::ClipboardHandle;

use super::{Value, WordApp, json};

/// Whether a pasted picture belongs in the document: the page has keyboard focus, and no
/// Backstage or dialog is open (#1349). A focused text field (comment, Find box) means the page
/// does not have focus, so `canvas_focused` already covers it; egui's own "wants keyboard input"
/// is true for the focused page itself and can't be used.
fn paste_target(canvas_focused: bool, backstage: bool, dialog: bool) -> bool {
    canvas_focused && !backstage && !dialog
}

impl WordApp {
    /// Select the picture or icon the person just inserted or pasted, so it shows its handles.
    /// `insert.picture` leaves the caret after it, which scripts and agents keep so their next
    /// typing doesn't replace it (#965).
    pub(crate) fn select_inserted_picture(&mut self, r: &Result<Value, String>) {
        if !r.as_ref().is_ok_and(|v| v.get("media").is_some() && v.get("canvasMember").is_none()) || !self.session.sel.is_collapsed() {
            return;
        }
        let end = self.session.sel.focus.clone();
        let Some(off) = end.off.checked_sub(wordcraft_doc::para::OBJ.len_utf8()) else { return };
        let start = wordcraft_doc::Pos { off, ..end.clone() };
        if self.session.doc.para_at(&start).and_then(|p| p.object_at(off)).is_some_and(|o| o.is_drawing()) {
            self.session.set_selection(wordcraft_engine::Selection { anchor: start, focus: end });
        }
    }

    /// Media key of the selected picture, if any.
    pub(crate) fn selected_picture_media(&self) -> Option<String> {
        match wordcraft_engine::cmd::objects::selected(&self.session) {
            Some((_, wordcraft_doc::para::InlineObject::Image { media, .. })) => Some(media),
            _ => None,
        }
    }

    /// Inserting a picture selects it, and the next insert would replace it. When several images
    /// arrive in one drop, put the caret after the picture placed by the previous file (#1592).
    pub(super) fn caret_after_placed_picture(&mut self, placed: bool) {
        if placed {
            self.session.set_selection(wordcraft_engine::Selection::caret(self.session.sel.focus.clone()));
        }
    }

    /// Whether `r` placed a picture in the text (and selected it). One taken into a selected
    /// Drawing Canvas leaves the canvas selected, so the next file of the drop joins it too.
    pub(super) fn placed_in_text(r: &Result<Value, String>) -> bool {
        r.as_ref().is_ok_and(|v| v.get("canvasMember").is_none())
    }

    /// A picked image replaces the pending Change Picture target, else it is inserted.
    pub(crate) fn insert_or_change_picture(&mut self, params: Value) -> Result<Value, String> {
        let target = std::mem::take(&mut self.change_picture_target);
        match (target, self.selected_picture_media()) {
            (Some(t), Some(m)) if t == m => self.run("picture.change", params),
            _ => self.run("insert.picture", params),
        }
    }

    /// Drop a pending Change Picture once the selection moved to another picture.
    pub(crate) fn clear_stale_change_picture(&mut self) {
        let stale = match (&self.change_picture_target, self.selected_picture_media()) {
            (Some(t), Some(m)) => t != &m,
            (Some(_), None) => true,
            _ => false,
        };
        if stale {
            self.change_picture_target = None;
        }
    }

    /// Whether a browser clipboard event should be given to the document instead of a native field.
    #[cfg(target_arch = "wasm32")]
    pub fn document_is_paste_target(&self, ctx: &egui::Context) -> bool {
        !self.keytips_active && !self.session.view.read_mode && paste_target(self.canvas.focused(ctx), self.ui.backstage, self.modal_open())
    }

    /// Try the browser's text and markup. A remote image tag can describe a clipboard
    /// picture without carrying its bytes. Return whether there was content to insert.
    #[cfg(target_arch = "wasm32")]
    pub fn paste_browser_text(&mut self, ctx: &egui::Context, content: Value) -> bool {
        if !self.document_is_paste_target(ctx) {
            return false;
        }
        if self.session.math.is_some() {
            return content
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|text| self.run("equation.type", json!({"text": text})).is_ok());
        }
        self.run("edit.paste", content).is_ok()
    }

    /// Insert the encoded picture files using the same command as Insert Pictures.
    #[cfg(target_arch = "wasm32")]
    pub fn paste_browser_pictures(&mut self, ctx: &egui::Context, pictures: Vec<Vec<u8>>) {
        if !self.document_is_paste_target(ctx) || self.session.math.is_some() {
            return;
        }
        let mut pictures = pictures.into_iter().peekable();
        while let Some(bytes) = pictures.next() {
            let data = wordcraft_engine::cmd::insert::base64_encode(&bytes);
            let placed = self.run("insert.picture", json!({"data": data}));
            if let Err(error) = &placed {
                self.status(error.clone());
            }
            if pictures.peek().is_some() {
                self.caret_after_placed_picture(Self::placed_in_text(&placed));
            }
        }
    }

    /// A paste the host delivered as an event (the browser's): run Paste once when the page is the
    /// edit target, otherwise leave it so the focused field's own paste applies (a text field
    /// ignores a picture). `arrived` holds in every pass of the frame, so this runs once per
    /// frame, from `frame_input`.
    pub(crate) fn paste_arrived(&mut self, ctx: &egui::Context) {
        let clipboard = ClipboardHandle::of(ctx);
        if !clipboard.arrived() {
            return;
        }
        if std::mem::take(&mut self.canvas.ignore_next_paste) {
            self.canvas.paste_wait_since = None;
            return;
        }
        #[cfg(target_arch = "wasm32")]
        {
            if !self.document_is_paste_target(ctx) || clipboard.formats().is_empty() {
                return;
            }
            // The installed clipboard exposes the same offer to every logic pass of its frame.
            // A document paste consumes it once, even when eframe revisits that frame.
            let id = egui::Id::unique("wordcraft-pasted-frame");
            let frame = ctx.cumulative_frame_nr();
            if !ctx.data_mut(|data| {
                if data.get_temp::<u64>(id) == Some(frame) {
                    return false;
                }
                data.insert_temp(id, frame);
                true
            }) {
                return;
            }
        }
        // PLAN(canvas-w9): cv.A10 `CanvasState::focused(&self, &egui::Context) -> bool`
        if paste_target(self.canvas.focused(ctx), self.ui.backstage, self.modal_open()) {
            let _ = self.run("edit.paste", json!({}));
        } else {
            log::debug!("pasted content ignored: the document is not the edit target");
        }
    }
}
