//! Keyboard: typing, editing keys and command shortcuts (the user's custom keys from Customize
//! Keyboard first, then the registry's `shortcut` fields).

use egui::{Key, Modifiers};
use serde_json::json;

use crate::WordApp;
use wordcraft_engine::ImeEditOutcome;

mod canvas;
mod ime;
mod shortcuts;

pub(crate) use canvas::{page_input, tick_paste_wait, window_cancel};
pub(crate) use ime::report_editor;
#[cfg(test)]
use ime::{ImeProof, MAX_IME_COMMIT_BYTES, MAX_IME_PREEDIT_BYTES, classify_ime_proof};
pub use shortcuts::{combo, key_name};

/// A web paint can cover multiple command/text boundaries. Canvas text is applied during
/// the pass, but the command board delivers shortcuts to WordApp at the next before_input.
/// Keep the suffix in arrival order, including any modifier, composition and release events.
#[derive(Default)]
pub struct BrowserInput {
    pending: std::collections::VecDeque<egui::Event>,
    target: Option<(u64, u64)>,
}

impl BrowserInput {
    /// Run immediately after before_input, so the previous pass's commands have taken effect.
    pub fn prepare(&mut self, app: &WordApp, ctx: &egui::Context, events: &mut Vec<egui::Event>) {
        if self.pending.is_empty() && !events.iter().any(|e| matches!(e, egui::Event::Key { pressed: true, modifiers, .. } if modifiers.command)) {
            return;
        }
        let target = (app.windows.shown(), app.session.document_id());
        if self.target.take() != Some(target) {
            self.pending.clear();
        }
        if !app.document_is_paste_target(ctx) {
            self.pending.clear();
            return;
        }
        self.pending.extend(events.drain(..));
        while let Some(event) = self.pending.pop_front() {
            let boundary = match &event {
                egui::Event::Key { key, pressed: true, modifiers, .. } if modifiers.command && !modifiers.alt => {
                    // Settle document navigation before a following Space can be routed as
                    // a canvas gesture. Let the board choose the actual command and binding.
                    matches!(key, Key::Home | Key::End)
                        || key_name(*key)
                            .and_then(|name| craft::keymap::Chord::parse(&combo(*modifiers, name, true)).ok())
                            .and_then(|chord| craft::ui::runtime::commands::holder(ctx, &chord))
                            .is_some_and(|cmd| cmd.id.starts_with("format.") || matches!(cmd.id.as_str(), "edit.undo" | "edit.redo"))
                }
                _ => false,
            };
            events.push(event);
            if boundary {
                while matches!(self.pending.front(), Some(egui::Event::Key { pressed: false, .. } | egui::Event::ModifiersChanged(_))) {
                    events.extend(self.pending.pop_front());
                }
                if !self.pending.is_empty() {
                    self.target = Some(target);
                    ctx.request_repaint();
                }
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests;
