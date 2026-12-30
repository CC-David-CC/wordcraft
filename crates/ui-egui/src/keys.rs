//! Keyboard: typing, editing keys and command shortcuts (the user's custom keys from Customize
//! Keyboard first, then the registry's `shortcut` fields).

use egui::{Key, Modifiers};
use serde_json::json;

use crate::WordApp;
use wordcraft_engine::ImeEditOutcome;

mod canvas;
mod ime;
mod shortcuts;

pub(crate) use canvas::{mod_shift_v_key_pressed, page_input, tick_paste_wait, window_cancel};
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
    primary_origin: Option<egui::Pos2>,
    released_selection: Option<(u64, wordcraft_engine::Selection)>,
}

impl BrowserInput {
    /// eframe forwards pointerdown immediately, then projects the same contact as a
    /// primary press immediately before Touch::Start. A second press can leave the
    /// canvas claiming Space after the tap. Keep the contact itself, movement, and up.
    fn track_pointer(&mut self, events: &mut Vec<egui::Event>) {
        use egui::{Event, PointerButton, TouchPhase};

        let mut index = 0;
        while let Some(event) = events.get(index) {
            match event {
                Event::PointerButton { button: PointerButton::Primary, pressed: true, pos, .. } => {
                    if self.primary_origin == Some(*pos)
                        && matches!(events.get(index + 1), Some(Event::Touch { phase: TouchPhase::Start, pos: finger, .. }) if finger == pos)
                    {
                        events.remove(index);
                        continue;
                    }
                    self.primary_origin = Some(*pos);
                }
                Event::PointerButton { button: PointerButton::Primary, pressed: false, .. }
                | Event::Touch { phase: TouchPhase::Cancel, .. }
                | Event::WindowFocused(false) => self.primary_origin = None,
                _ => {}
            }
            index += 1;
        }
    }

    /// Run immediately after before_input, so the previous pass's commands have taken effect.
    pub fn prepare(&mut self, app: &WordApp, ctx: &egui::Context, events: &mut Vec<egui::Event>) {
        let mut held = self.primary_origin.is_some();
        self.track_pointer(events);
        let dragging = app.canvas.text_dragging();
        if !dragging
            && self.pending.is_empty()
            && !events.iter().any(|e| matches!(e, egui::Event::Key { pressed: true, modifiers, .. } if modifiers.command))
        {
            return;
        }
        let target = (app.windows.shown(), app.session.document_id());
        let cancelled = events.iter().any(|e| matches!(e, egui::Event::WindowFocused(false) | egui::Event::PointerButton { pressed: true, .. }));
        let moved = self.released_selection.take().is_some_and(|(rev, sel)| rev != app.session.rev() || sel != app.session.sel || cancelled);
        if self.target.take() != Some(target) || moved {
            self.pending.clear();
        }
        if !app.document_is_paste_target(ctx) {
            self.pending.clear();
            return;
        }
        // A touch can deliver both pointer and touch releases. The page tool consumes one
        // gesture phase per pass and claims Space while dragging. Let it finish the release
        // before the following typing, including any composition and shortcuts in that batch.
        self.pending.extend(events.drain(..));
        while let Some(event) = self.pending.pop_front() {
            if dragging && !cancelled {
                match &event {
                    egui::Event::PointerButton { button: egui::PointerButton::Primary, pressed, .. } => held = *pressed,
                    egui::Event::Key { pressed: true, .. } | egui::Event::Text(_) | egui::Event::Ime(_) if !held => {
                        self.pending.push_front(event);
                        self.target = Some(target);
                        self.released_selection = Some((app.session.rev(), app.session.sel.clone()));
                        ctx.request_repaint();
                        break;
                    }
                    _ => {}
                }
            }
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
