use craft::automation::control::{ControlChannel, Reply};
use craft::automation::screenshot::DocumentId;
use craft::ui::runtime::motion::now;
use craft::ui::runtime::windows::WindowHost;
use wordcraft_engine::file_access::{AutomationRoots, confine};

use super::WordApp;
use crate::control;

impl WordApp {
    /// Answers the requests that arrive on `channel`: the control server's, or an example's or a test's own.
    pub fn with_control(mut self, channel: ControlChannel) -> Self {
        self.control = Some(channel);
        self
    }

    /// The active document as a screenshot sees it: its generation changes on every switch.
    fn capture_document(&self) -> Option<DocumentId> {
        Some(DocumentId::new(self.session.document_id(), self.session.rev()))
    }

    /// The control channel's logic phase: finishes captures and input waiters, then, once the
    /// fonts are warm, runs the queued requests and answers them. The agent link's requests, and
    /// the screenshots they save, read and write only inside the agent's folders.
    pub(crate) fn control_logic(&mut self, ctx: &egui::Context) {
        let roots = self.agent_roots();
        confine(roots.as_ref(), || self.control_logic_in(ctx));
    }

    fn control_logic_in(&mut self, ctx: &egui::Context) {
        let Some(mut channel) = self.control.take() else { return };
        let host = WindowHost::of(ctx);
        let document = self.capture_document();
        channel.captures.note_windows(&host, document);
        let finished = channel.captures.drain(now(), document);
        channel.finish_captures(finished, &mut |path, bytes| control::write_automation_file(path, bytes));
        channel.poll_input(&host);
        channel.poll_access_trees(ctx);
        // A request run before the fonts are warm would see a layout with no usable atlas.
        if self.fonts_frames >= 2 {
            while let Some(mut req) = channel.next_request() {
                #[cfg(not(target_arch = "wasm32"))]
                // The launcher already binds the channel to the window's roots.
                // Only older clients repeat them in each request. Both are agents.
                let from_agent = self.agent_roots().is_some() || req.params.get(AGENT_ROOTS).is_some();
                let reply = match bind_agent_roots(&mut req.params, self.agent_roots().as_deref()) {
                    #[cfg(not(target_arch = "wasm32"))]
                    Ok(()) if from_agent => control::handle_agent(self, ctx, &req),
                    Ok(()) => control::handle(self, ctx, &req),
                    Err(refused) => Reply::from_result(Err(refused)),
                };
                // Requests of one pass can close File and open it again before the window's
                // next frame; the failed Browse's notice must not outlive the close (#1464).
                if !self.ui.backstage {
                    self.backstage_state.browse_error = None;
                }
                let document = self.capture_document();
                channel.settle(req, reply, document, f64::from(ctx.global_style().animation_time) * 1000.0);
            }
        }
        // The library does not wake the window for a queued capture or an access-tree wait; both
        // need passes to settle (`Captures` leaves the repainting to the app).
        if channel.captures.any_pending() {
            ctx.request_repaint_of(self.active_viewport());
        }
        if channel.waiting() > 0 || channel.captures.any_pending() {
            ctx.request_repaint_after(std::time::Duration::from_millis(16));
        }
        self.control = Some(channel);
    }

    /// The control channel's UI phase: issues the due screenshots from a pass that drew the
    /// layout. A discarded pass is a layout nobody sees, so it neither counts nor issues.
    pub(crate) fn control_ui(&mut self, ctx: &egui::Context) {
        // Every native window is drawn in turn. A background paint temporarily
        // installs its document, but is not a switch of the capture target.
        // Keep the queued document and viewport checks in the capture channel.
        if ctx.will_discard() || !self.is_capture_pass() {
            return;
        }
        let roots = self.agent_roots();
        confine(roots.as_ref(), || self.control_ui_in(ctx));
    }

    pub(crate) fn is_capture_pass(&self) -> bool {
        !self.windows.native() || self.windows.active().is_none_or(|id| id == self.windows.shown())
    }

    fn control_ui_in(&mut self, ctx: &egui::Context) {
        let Some(mut channel) = self.control.take() else { return };
        let host = WindowHost::of(ctx);
        let document = self.capture_document();
        channel.captures.note_pass();
        let finished = channel.captures.issue(&host, now(), document);
        channel.finish_captures(finished, &mut |path, bytes| control::write_automation_file(path, bytes));
        self.control = Some(channel);
    }
}

/// The web build has no agent link: nothing is confined.
#[cfg(target_arch = "wasm32")]
impl WordApp {
    pub(crate) fn agent_roots(&self) -> Option<std::sync::Arc<wordcraft_engine::file_access::AutomationRoots>> {
        None
    }

    pub(crate) fn frame_roots(&self, _: &egui::Context) -> Option<std::sync::Arc<wordcraft_engine::file_access::AutomationRoots>> {
        None
    }
}

/// The roots a request was sent for (`agentRoots`: `read` and `write`, which `wordcraft-cli mcp`
/// adds for the roots it was started with), taken out of `params` and checked against the roots
/// this window confines agents to now (`active`): a request whose roots aren't those is refused
/// before it runs (RFC-0015 §6), so a CLI never works in folders other than its own, whatever the
/// settings file says. A request without `agentRoots` is left as it is.
pub(crate) fn bind_agent_roots(params: &mut serde_json::Value, active: Option<&AutomationRoots>) -> Result<(), String> {
    let Some(sent) = params.as_object_mut().and_then(|p| p.remove(AGENT_ROOTS)) else { return Ok(()) };
    let path = |key: &str| sent.get(key).and_then(serde_json::Value::as_str).map(std::path::Path::new);
    let Some(active) = active else {
        return Err("this window confines agents to no folders now, so it takes no request sent for the roots of `wordcraft-cli mcp`".into());
    };
    let (read, write) = (path("read"), path("write"));
    if read.is_some() && read == active.read_root() && write.is_some() && write == active.write_root() {
        return Ok(());
    }
    let show = |p: Option<&std::path::Path>| p.map_or_else(|| "none".to_string(), |p| p.display().to_string());
    Err(format!(
        "this window's agent folders (read {}, write {}) aren't the roots `wordcraft-cli mcp` was started with (read {}, write {}): restart it with the folders in File › Options › Agents as the roots",
        show(active.read_root()),
        show(active.write_root()),
        show(read),
        show(write)
    ))
}

/// The request parameter [`bind_agent_roots`] reads.
pub(crate) const AGENT_ROOTS: &str = "agentRoots";
