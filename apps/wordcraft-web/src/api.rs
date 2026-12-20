//! `window.wordcraft`: the page command API (`craft-web-api`, storytold/craft-libs#413) over the
//! app's own control channel, the one the desktop control server drives (`docs/control-protocol.md`).
//!
//! The crate owns the JavaScript side (`request`, `execute`, `commands`, `docInspect`, `uiInspect`,
//! `screenshot`, as promises with a timeout). This module is WordCraft's part: a [`Request`] that
//! queues a [`ControlRequest`] for the app, which answers it on its next frame, and waits for the
//! reply. A call the page gave up on still runs when the app reaches it, as it does for a desktop
//! client that timed out.

use std::rc::Rc;
use std::sync::mpsc::{Receiver, TryRecvError, channel};

use craft::automation::control::ControlRequest;
use craft::web_api::methods::Methods;
use craft::web_api::page::{PageApi, Request};
use serde_json::{Value, json};
use wasm_bindgen_futures::JsFuture;

/// The app id in `window.<app>`.
const APP: &str = "wordcraft";

/// How often a waiting call looks for the app's reply, in milliseconds (about a frame).
const POLL_MS: i32 = 16;

/// Put `window.wordcraft` on the page and return the queue the app drains each frame (hand it to
/// `ControlChannel::new`). An existing `window.wordcraft` keeps the functions it already has.
pub fn install(ctx: egui::Context) -> (Receiver<ControlRequest>, WriterChannel) {
    let (outgoing, incoming) = std::sync::mpsc::sync_channel(1);
    let (queue, requests) = channel::<ControlRequest>();
    let request: Request = Rc::new(move |method, params| {
        if method == "webos.writer" {
            let (sender, reply) = channel();
            if outgoing.try_send((params, sender)).is_err() {
                return Box::pin(async { json!({"ok":false,"error":"writer is busy"}) });
            }
            ctx.request_repaint();
            return Box::pin(wait(reply));
        }
        let params = super::page_params::control_params(&method, params);
        let (control, reply) = ControlRequest::new(method, params);
        if queue.send(control).is_err() {
            return Box::pin(async { json!({"ok": false, "error": "the app is not running"}) });
        }
        ctx.request_repaint();
        Box::pin(wait(reply))
    });
    if let Err(e) = Rc::new(PageApi::new(APP, Methods::default(), request)).install() {
        log::warn!("couldn't install window.{APP}: {e:?}");
    }
    (requests, WriterChannel { incoming, writer: Default::default() })
}

/// One bounded, account-hosted writer. A timed-out request still in the queue
/// cannot commit. The parent grants exactly the serialized instruction once,
/// synchronously, immediately before the editor checks its own revision.
pub struct WriterChannel {
    incoming: Receiver<(Value, std::sync::mpsc::Sender<Value>)>,
    writer: super::writer::Writer,
}

fn permitted(owner: &str, instruction: &str) -> bool {
    use wasm_bindgen::{JsCast, JsValue};
    let Some(window) = web_sys::window() else { return false };
    let Ok(value) = js_sys::Reflect::get(&window, &JsValue::from_str("__webosWordWriter")) else { return false };
    let Some(check) = value.dyn_ref::<js_sys::Function>() else { return false };
    check.call2(&JsValue::UNDEFINED, &JsValue::from_str(owner), &JsValue::from_str(instruction)).ok().and_then(|v| v.as_bool()) == Some(true)
}

impl WriterChannel {
    pub fn step(&mut self, app: &mut wordcraft_ui_egui::WordApp, ctx: &egui::Context) {
        if !self.writer.owner().is_empty() && !permitted(self.writer.owner(), "") {
            self.writer = Default::default();
            app.set_writer_caret(None);
            ctx.request_repaint();
        }
        let Ok((input, reply)) = self.incoming.try_recv() else { return };
        let result = self.commit(app, &input);
        let response = match result {
            Ok(value) => {
                app.set_writer_caret(Some(self.writer.point()));
                ctx.request_repaint();
                json!({"ok":true,"result":value})
            }
            Err(message) => json!({"ok":false,"error":message}),
        };
        let _ = reply.send(response);
    }

    fn commit(&mut self, app: &mut wordcraft_ui_egui::WordApp, input: &Value) -> Result<Value, &'static str> {
        let serialized = input["instruction"].as_str().filter(|s| s.len() <= 32768).ok_or("missing instruction")?;
        let mut request: Value = serde_json::from_str(serialized).map_err(|_| "invalid instruction")?;
        let owner = request["owner"].as_str().filter(|s| !s.is_empty()).ok_or("missing writer")?;
        if !app.writer_ready() || !permitted(owner, serialized) {
            return Err("writer unavailable");
        }
        // Hit-test the last visible page at admission. No synthetic event
        // goes to the human keyboard focus, menus or another application.
        if request["action"] == "mcp" && request["args"]["name"] == "click" {
            let a = &request["args"]["arguments"];
            if let (Some(x), Some(y)) = (a["x"].as_f64(), a["y"].as_f64()) {
                let point = egui::pos2(x as f32, y as f32);
                request["hit"] = json!(wordcraft_ui_egui::canvas::pos_from_screen(app, point));
            }
        }
        self.writer.apply(&mut app.session, &request)
    }
}

/// The app's reply, polled about once a frame.
async fn wait(reply: Receiver<Value>) -> Value {
    loop {
        match reply.try_recv() {
            Ok(reply) => return reply,
            Err(TryRecvError::Empty) => sleep(POLL_MS).await,
            Err(TryRecvError::Disconnected) => return json!({"ok": false, "error": "the app dropped the request"}),
        }
    }
}

async fn sleep(ms: i32) {
    let promise = js_sys::Promise::new(&mut |resolve, _| {
        if let Some(window) = web_sys::window() {
            let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(&resolve, ms);
        }
    });
    let _ = JsFuture::from(promise).await;
}
