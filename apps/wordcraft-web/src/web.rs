//! The browser shell: the framework host (files, intake, clipboard, print, settings), the
//! unsaved-changes guard and the eframe web runner.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, TryRecvError};

use craft::automation::control::ControlChannel;
use craft::host::{Files, Host, Wake};
use craft::platform::appearance::SystemReader;
use craft::platform::browser_files::BrowserFiles;
use craft::platform::clipboard::{Clipboard, ClipboardError, EventClipboard, Flavor, HTML, RTF, TEXT};
use craft::platform::open::{DroppedFile, FileIntake, IntakeSender};
use craft::print::spool::Spool;
use craft::settings::SharedSettings;
use craft::ui::InstallSpec;
use craft::ui::shell::embed;
use craft::window::system::NoWindows;
use serde_json::{Value, json};
use wasm_bindgen::JsCast as _;
use wordcraft_engine::{Selection, Session};
use wordcraft_ui_egui::{Services, WordApp};

mod font_store;
const CANVAS_ID: &str = "wordcraft_canvas";
const LOADING_ID: &str = "wordcraft_loading";

pub fn start() {
    eframe::WebLogger::init(log::LevelFilter::Info).ok();
    wasm_bindgen_futures::spawn_local(async {
        let Some(document) = web_sys::window().and_then(|w| w.document()) else {
            log::error!("no document");
            return;
        };
        let Some(canvas) = document.get_element_by_id(CANVAS_ID).and_then(|e| e.dyn_into::<web_sys::HtmlCanvasElement>().ok()) else {
            log::error!("missing <canvas id=\"{CANVAS_ID}\">");
            return;
        };
        // Host modes (`craft-web-host`): `?host=parent`, a same-origin page framing WordCraft, opens documents in
        // it and stores what it saves (`host`); unframed there is no parent, so that URL on its
        // own stays the normal app with downloads. `data-host="page"` on the canvas opts a page
        // in instead: it runs WordCraft in its own document and talks over DOM `CustomEvent`s
        // on the canvas (`host`). The host guards leaving the page, so this one doesn't.
        let bridge = crate::host::Bridge::detect(&canvas);
        let app_bridge = bridge.clone();
        let dirty = Rc::new(Cell::new(false));
        let mut options = eframe::WebOptions::default();
        if let eframe::egui_wgpu::WgpuSetup::CreateNew(create) = &mut options.wgpu_options.wgpu_setup {
            if query().contains("webgl") {
                create.instance_descriptor.backends = eframe::wgpu::Backends::GL;
            }
            let device_descriptor = create.device_descriptor.clone();
            create.device_descriptor = Arc::new(move |adapter| {
                let mut descriptor = device_descriptor(adapter);
                let texture_limit = adapter.limits().max_texture_dimension_2d;
                let requested_size = &mut descriptor.required_limits.max_texture_dimension_2d;
                *requested_size = (*requested_size).min(texture_limit);
                descriptor
            });
        }
        let result = eframe::WebRunner::new()
            .start(
                canvas,
                options,
                Box::new(move |cc| {
                    if let Some(rs) = &cc.wgpu_render_state {
                        log::info!("wordcraft-web: wgpu backend {:?}", rs.adapter.get_info().backend);
                    }
                    let ctx = cc.egui_ctx.clone();
                    // The clipboard bridge writes text to the browser. Document paste is handled
                    // separately so the same browser event can't insert the content twice.
                    let frame_ctx = ctx.clone();
                    let copy_ctx = ctx.clone();
                    let event_clipboard = EventClipboard::new(move || frame_ctx.cumulative_frame_nr(), move |flavors| copy_out(&copy_ctx, flavors))
                        .with_wake(waker(&ctx));
                    let document_paste_target = Rc::new(Cell::new(false));
                    let pending_clipboard = Rc::new(RefCell::new(VecDeque::new()));
                    if let Err(e) = listen_for_paste(document_paste_target.clone(), pending_clipboard.clone(), ctx.clone()) {
                        log::error!("browser clipboard paste is unavailable: {e}");
                    }
                    if let Err(e) = route_document_keys(document_paste_target.clone()) {
                        log::error!("browser shortcut routing is unavailable: {e}");
                    }

                    // The browser's locale picks the new document's paper, the units and the
                    // decimal separator (#838).
                    let region = wordcraft_ui_egui::i18n::system_region();

                    // The stored interface language picks the fonts' script coverage, so the settings open first.
                    let hosted = app_bridge.is_some() && query_param("documentHost").as_deref() == Some("1");
                    let profile = query_param("hostProfile");
                    let (settings, report) = crate::prefs::open(hosted, profile.as_deref());
                    if report.has_problems() {
                        log::warn!("preferences: {report:?}");
                    }
                    let lang = wordcraft_ui_egui::i18n::Lang::from_pref(&settings.lock().get().language);
                    let spec = InstallSpec::new(craft::host::target::ShellInfo::current(), Arc::new(NoWindows))
                        .app_id("wordcraft")
                        .system(SystemReader::start(waker(&ctx)))
                        .clipboard(Clipboard::new(event_clipboard));
                    if let Err(e) = embed::install(&ctx, spec, &wordcraft_ui_egui::ui_fonts(lang)) {
                        log::error!("wordcraft-web: the UI runtime did not install: {e:?}");
                    }

                    // Files: the browser's pickers and downloads; a host page stores what is saved instead.
                    let browser = Arc::new(BrowserFiles::new(waker(&ctx)));
                    if app_bridge.is_none()
                        && let Err(e) = guard_unload(dirty.clone(), browser.clone())
                    {
                        log::error!("no unsaved-changes guard: {e}");
                    }
                    let hosted_files = app_bridge.as_ref().map(|_| Arc::new(crate::host::HostedFiles::new(browser.clone())));
                    let files: Arc<dyn Files> = match &hosted_files {
                        Some(files) => files.clone(),
                        None => browser.clone(),
                    };

                    let host = Arc::new(
                        Host::builder(wordcraft_ui_egui::APP)
                            .i18n(wordcraft_ui_egui::i18n::catalogs())
                            .files(files)
                            .settings(Arc::new(settings.clone()))
                            .lang(lang.craft_lang())
                            .build(),
                    );

                    let (intake, sender) = FileIntake::new(Wake::new(waker(&ctx)));

                    // In host mode the parent sends the document to edit; no sample meanwhile.
                    let sample = app_bridge.is_none() && query().contains("sample");
                    // A blank document is made below, once the preferences and the Normal template are in.
                    let doc = if sample { wordcraft_engine::sample::sample_document() } else { wordcraft_engine::doc::Document::new() };
                    let mut session = Session::new(doc);
                    session.system_region = region;
                    if let Some(key) = crate::prefs::normal_key(hosted, profile.as_deref()) {
                        session.normal_store = Some(std::sync::Arc::new(NormalStore(key)));
                    }
                    let messages = Rc::new(RefCell::new(Vec::new()));
                    let mut services = services(ctx.clone(), dirty, messages.clone(), intake);
                    font_store::connect(&mut services, crate::prefs::font_database_key(hosted, profile.as_deref()), ctx.clone());
                    if let (Some(bridge), Some(files)) = (&app_bridge, hosted_files) {
                        bridge.connect(&mut services, sender.clone(), ctx.clone(), files);
                    }
                    let (requests, writer) = crate::api::install(ctx.clone());
                    let mut app = WordApp::new(session, services).with_host(host).with_settings(settings).with_control(ControlChannel::new(requests));
                    app.autosave = false;
                    app.tell_about_font_downloads();
                    // The first blank document, like every other: the Normal template's formatting
                    // (#4237), on the paper of the region chosen in File › Options, else the
                    // browser's (#838).
                    if !sample {
                        let doc = app.session.normal_document();
                        app.session.set_document(doc);
                    }
                    // No document to show: start on File › Home, as the desktop app does (#766).
                    if !sample {
                        app.start_screen();
                    }
                    if app_bridge.is_some()
                        && let Some(name) = query_param("author")
                    {
                        crate::host::Bridge::set_author(&mut app, &name);
                    }
                    Ok(Box::new(WebShell {
                        app,
                        writer,
                        input: Default::default(),
                        sender,
                        messages,
                        document_paste_target,
                        pending_clipboard,
                        pending_pictures: None,
                    }))
                }),
            )
            .await;
        // Ready only once the runner is up: starting can still fail after the app is made.
        if let Some(bridge) = &bridge {
            match &result {
                Ok(()) => bridge.post_ready(),
                Err(e) => bridge.post_failed(&format!("{e:?}")),
            }
        }
        if let Some(el) = document.get_element_by_id(LOADING_ID) {
            match result {
                Ok(()) => el.remove(),
                Err(e) => el.set_inner_html(&format!("<p>WordCraft failed to start: {e:?}</p><p>A browser with WebGPU or WebGL2 is required.</p>")),
            }
        }
    });
}

fn query() -> String {
    web_sys::window().and_then(|w| w.location().search().ok()).unwrap_or_default()
}

fn query_param(key: &str) -> Option<String> {
    web_sys::UrlSearchParams::new_with_str(&query()).ok()?.get(key)
}

/// A wake that asks `ctx` for a frame; callable from any task.
fn waker(ctx: &egui::Context) -> impl Fn() + Send + Sync + Clone + 'static {
    let ctx = ctx.clone();
    move || ctx.request_repaint()
}

/// The clipboard's copy path: eframe's own text copy is the browser's only write.
fn copy_out(ctx: &egui::Context, flavors: &[Flavor]) -> Result<usize, ClipboardError> {
    let (index, text) = flavors.iter().enumerate().find(|(_, f)| f.mime == TEXT).ok_or(ClipboardError::NoFormat)?;
    ctx.copy_text(String::from_utf8_lossy(&text.data).into_owned());
    Ok(index)
}

/// Wraps the app to read dropped files asynchronously (browsers can't read them synchronously)
/// and feed them through the intake.
struct WebShell {
    app: WordApp,
    writer: crate::api::WriterChannel,
    input: wordcraft_ui_egui::keys::BrowserInput,
    sender: IntakeSender,
    messages: Rc<RefCell<Vec<String>>>,
    document_paste_target: Rc<Cell<bool>>,
    pending_clipboard: Rc<RefCell<VecDeque<BrowserPaste>>>,
    pending_pictures: Option<PendingPictures>,
}

struct BrowserPaste {
    text: Option<Value>,
    pictures: Vec<web_sys::File>,
}

struct PendingPictures {
    document: u64,
    revision: u64,
    selection: Selection,
    result: Receiver<Vec<Vec<u8>>>,
}

impl WebShell {
    /// Process each browser paste in order. Keep pictures at their original edit target if
    /// reading the browser's files takes longer than a frame.
    fn paste_document_clipboard(&mut self, ctx: &egui::Context) {
        if let Some(pending) = self.pending_pictures.as_ref() {
            let pictures = match pending.result.try_recv() {
                Ok(pictures) => pictures,
                Err(TryRecvError::Empty) => return,
                Err(TryRecvError::Disconnected) => Vec::new(),
            };
            if self.app.session.document_id() == pending.document
                && self.app.session.rev() == pending.revision
                && self.app.session.sel == pending.selection
            {
                self.app.paste_browser_pictures(ctx, pictures);
            }
            self.pending_pictures = None;
        }
        while let Some(paste) = self.pending_clipboard.borrow_mut().pop_front() {
            if !self.app.document_is_paste_target(ctx) {
                continue;
            }
            if paste.text.is_some_and(|text| self.app.paste_browser_text(ctx, text)) || paste.pictures.is_empty() {
                continue;
            }
            let (send, result) = mpsc::channel();
            let ctx = ctx.clone();
            wasm_bindgen_futures::spawn_local(async move {
                let mut pictures = Vec::new();
                for picture in paste.pictures {
                    match wasm_bindgen_futures::JsFuture::from(picture.array_buffer()).await {
                        Ok(buffer) => pictures.push(js_sys::Uint8Array::new(&buffer).to_vec()),
                        Err(e) => log::error!("couldn't read the pasted picture: {e:?}"),
                    }
                }
                let _ = send.send(pictures);
                ctx.request_repaint();
            });
            self.pending_pictures = Some(PendingPictures {
                document: self.app.session.document_id(),
                revision: self.app.session.rev(),
                selection: self.app.session.sel.clone(),
                result,
            });
            return;
        }
    }
}

impl eframe::App for WebShell {
    /// Forwards queued host messages and clipboard events before advancing the app.
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        let msgs = std::mem::take(&mut *self.messages.borrow_mut());
        for msg in msgs {
            self.app.status(msg);
        }
        self.paste_document_clipboard(ctx);
        self.app.poll_browser_paste();
        self.app.logic(ctx);
        self.writer.step(&mut self.app, ctx);
    }

    /// Takes the browser's dropped files once per frame, before any pass, and spawns asynchronous
    /// byte reads into the intake (browsers can't read them synchronously); then hands the runtime's
    /// output to the app and gives the coming passes the app's input.
    fn raw_input_hook(&mut self, ctx: &egui::Context, raw: &mut egui::RawInput) {
        for f in std::mem::take(&mut raw.dropped_files) {
            let sender = self.sender.clone();
            wasm_bindgen_futures::spawn_local(async move {
                let name = f.path().file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "dropped".into());
                match f.bytes_async().await {
                    Ok(bytes) => {
                        let file = DroppedFile { path: None, name, bytes: Some(Arc::from(bytes)), handle: None };
                        sender.dropped(vec![file]);
                    }
                    Err(e) => log::error!("couldn't read dropped file {name}: {e}"),
                }
            });
        }
        embed::before_input(ctx, |out| self.app.frame_input(out));
        self.input.prepare(&self.app, ctx, &mut raw.events);
    }

    /// Draws the app.
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        // No `embed::before_ui`: it fits and routes a native window, and the page's canvas is neither.
        // A minimized WebOS iframe has a zero-size viewport. Its layout cannot
        // place the caret, but logic must keep servicing pending host requests.
        if !ui.ctx().input(|input| input.viewport_rect().is_positive()) {
            self.document_paste_target.set(false);
            return;
        }
        self.app.ui(ui);
        self.document_paste_target.set(self.app.document_is_paste_target(ui.ctx()));
    }
}

/// Total encoded picture bytes accepted from one browser clipboard event.
const MAX_PASTED_BYTES: f64 = (200u32 << 20) as f64;
/// Most pictures one paste inserts.
const MAX_PASTED_PICTURES: u32 = 20;

/// Keep browser Find and zoom from taking focus during document commands.
fn route_document_keys(document_editing: Rc<Cell<bool>>) -> Result<(), String> {
    let document = web_sys::window().and_then(|w| w.document()).ok_or("no document")?;
    let keydown = wasm_bindgen::closure::Closure::<dyn FnMut(web_sys::KeyboardEvent)>::new(move |event: web_sys::KeyboardEvent| {
        if !document_editing.get() || event.alt_key() {
            return;
        }
        let key = event.key();
        let command = event.ctrl_key() || event.meta_key();
        let document_find = !event.shift_key() && key.eq_ignore_ascii_case("f");
        if command && (matches!(key.as_str(), "=" | "+") || document_find) {
            event.prevent_default();
        } else if (command && !event.shift_key() && key.eq_ignore_ascii_case("v")) || (!command && event.shift_key() && key == "Insert") {
            // The browser's native paste event supplies the payload. The key press itself must
            // never dispatch an additional WordCraft paste.
            event.stop_immediate_propagation();
        }
    });
    document.add_event_listener_with_callback_and_bool("keydown", keydown.as_ref().unchecked_ref(), true).map_err(|e| format!("{e:?}"))?;
    keydown.forget();
    Ok(())
}

/// Capture the browser's alternate paste representations while the event exposes them.
/// Other fields still use eframe's ordinary paste event.
fn listen_for_paste(
    document_paste_target: Rc<Cell<bool>>,
    pending_clipboard: Rc<RefCell<VecDeque<BrowserPaste>>>,
    ctx: egui::Context,
) -> Result<(), String> {
    let document = web_sys::window().and_then(|w| w.document()).ok_or("no document")?;
    let on_paste = wasm_bindgen::closure::Closure::<dyn FnMut(web_sys::ClipboardEvent)>::new(move |e: web_sys::ClipboardEvent| {
        let Some(data) = e.clipboard_data() else { return };
        if !document_paste_target.get() {
            // eframe handles paste into a focused dialog or other text input.
            return;
        }
        let mut fields: serde_json::Map<_, _> = [(TEXT, "text"), (HTML, "html"), (RTF, "rtf")]
            .into_iter()
            .filter_map(|(mime, field)| {
                let value = data.get_data(mime).ok()?;
                (!value.is_empty() && value.len() <= wordcraft_engine::cmd::paste::MAX_PASTE_BYTES)
                    .then(|| (String::from(field), Value::String(value)))
            })
            .collect();
        let text = (!fields.is_empty()).then(|| {
            fields.insert("privateClipboard".into(), json!(false));
            Value::Object(fields)
        });
        let mut pictures = Vec::new();
        let mut remaining = MAX_PASTED_BYTES;
        if let Some(files) = data.files() {
            for i in 0..files.length().min(MAX_PASTED_PICTURES) {
                let Some(file) = files.get(i) else { continue };
                if file.type_().starts_with("image/") && file.size() > 0.0 && file.size() <= remaining {
                    remaining -= file.size();
                    pictures.push(file);
                }
            }
        }
        if text.is_none() && pictures.is_empty() {
            return;
        }
        e.prevent_default();
        e.stop_immediate_propagation();
        let mut pending = pending_clipboard.borrow_mut();
        if pending.len() < 4 {
            pending.push_back(BrowserPaste { text, pictures });
            ctx.request_repaint();
        }
    });
    document.add_event_listener_with_callback_and_bool("paste", on_paste.as_ref().unchecked_ref(), true).map_err(|e| format!("{e:?}"))?;
    // The listener lives as long as the page.
    on_paste.forget();
    Ok(())
}

/// Read only the supported text formats and cap bytes before copying clipboard data into Wasm.
async fn read_browser_clipboard(text_only: bool) -> Result<Value, String> {
    use wasm_bindgen_futures::JsFuture;
    use wordcraft_engine::cmd::paste::MAX_PASTE_BYTES;

    let unavailable = || "Clipboard access is unavailable. Use Ctrl+V or Command+V to paste.".to_string();
    let empty = || "The clipboard has no supported text. Use Ctrl+V or Command+V to paste other supported content.".to_string();
    let clipboard = web_sys::window().ok_or_else(unavailable)?.navigator().clipboard();
    let has_method = |method: &str| js_sys::Reflect::get(&clipboard, &method.into()).is_ok_and(|value| value.is_function());
    if text_only || !has_method("read") {
        if !has_method("readText") {
            return Err(unavailable());
        }
        let text = JsFuture::from(clipboard.read_text()).await.map_err(|_| unavailable())?.as_string().ok_or_else(empty)?;
        if text.len() > MAX_PASTE_BYTES {
            return Err("Clipboard text is too large to paste.".into());
        }
        return if text.is_empty() { Err(empty()) } else { Ok(json!({"text": text, "privateClipboard": false})) };
    }

    let items: js_sys::Array = JsFuture::from(clipboard.read()).await.map_err(|_| unavailable())?.unchecked_into();
    let mut oversized = false;
    for item in items.iter().take(4) {
        let item: web_sys::ClipboardItem = item.unchecked_into();
        let types = item.types();
        let mut fields = serde_json::Map::new();
        for (mime, field) in [(TEXT, "text"), (HTML, "html"), (RTF, "rtf")] {
            if !types.includes(&mime.into(), 0) {
                continue;
            }
            let Ok(data) = JsFuture::from(item.get_type(mime)).await else { continue };
            let blob: web_sys::Blob = data.unchecked_into();
            if blob.size() > MAX_PASTE_BYTES as f64 {
                oversized = true;
                continue;
            }
            if let Some(text) = JsFuture::from(blob.text()).await.ok().and_then(|value| value.as_string()).filter(|text| !text.is_empty()) {
                fields.insert(field.into(), Value::String(text));
            }
        }
        if !fields.is_empty() {
            fields.insert("privateClipboard".into(), Value::Bool(false));
            return Ok(Value::Object(fields));
        }
    }
    if oversized { Err("Clipboard text is too large to paste.".into()) } else { Err(empty()) }
}

/// `dirty` is the flag the `beforeunload` guard reads ([`guard_unload`]).
fn services(ctx: egui::Context, dirty: Rc<Cell<bool>>, messages: Rc<RefCell<Vec<String>>>, intake: FileIntake) -> Services {
    let print_ctx = ctx.clone();
    let clipboard_ctx = ctx.clone();
    let font_ctx = ctx;
    let font_messages = messages;
    Services {
        read_browser_clipboard: Some(Box::new(move |text_only| {
            let (send, receive) = std::sync::mpsc::channel();
            let clipboard_ctx = clipboard_ctx.clone();
            wasm_bindgen_futures::spawn_local(async move {
                let _ = send.send(read_browser_clipboard(text_only).await);
                clipboard_ctx.request_repaint();
            });
            receive
        })),
        print_async: Some(Box::new(move |bytes| print_pdf(bytes, print_ctx.clone()))),
        intake: Some(intake),
        on_dirty: Some(Box::new(move |d| dirty.set(d))),
        load_system_fonts: Some(Box::new(move || {
            load_system_fonts(font_ctx.clone(), font_messages.clone());
        })),
        ..Default::default()
    }
}

/// Most local fonts one Load System Installed Fonts installs (a designer's machine has thousands).
const MAX_SYSTEM_FONTS: usize = 500;
/// Most font bytes one Load System Installed Fonts reads into memory (wasm memory is small).
const MAX_SYSTEM_FONT_BYTES: usize = 256 << 20;
/// Most local fonts looked at, installed or not (already available, unreadable, too big).
const MAX_SYSTEM_FONTS_TRIED: u32 = 4000;

/// Query the browser's Local Font Access API (`window.queryLocalFonts()`) and install the faces
/// into the global font database, up to [`MAX_SYSTEM_FONTS`] faces and [`MAX_SYSTEM_FONT_BYTES`].
fn load_system_fonts(ctx: egui::Context, messages: Rc<RefCell<Vec<String>>>) {
    wasm_bindgen_futures::spawn_local(async move {
        let Some(window) = web_sys::window() else {
            return;
        };
        let query_fn = match js_sys::Reflect::get(&window, &wasm_bindgen::JsValue::from_str("queryLocalFonts")) {
            Ok(val) if val.is_function() => js_sys::Function::from(val),
            _ => {
                messages.borrow_mut().push(wordcraft_ui_egui::i18n::t("Local font access is not supported by your browser.").to_string());
                ctx.request_repaint();
                return;
            }
        };
        let fonts_promise = match query_fn.call0(&window) {
            Ok(p) => js_sys::Promise::from(p),
            Err(e) => {
                log::warn!("queryLocalFonts call failed: {e:?}");
                messages.borrow_mut().push(wordcraft_ui_egui::i18n::t("Local font access was denied.").to_string());
                ctx.request_repaint();
                return;
            }
        };
        let fonts_val = match wasm_bindgen_futures::JsFuture::from(fonts_promise).await {
            Ok(val) => val,
            Err(e) => {
                log::warn!("queryLocalFonts promise rejected: {e:?}");
                messages.borrow_mut().push(wordcraft_ui_egui::i18n::t("Local font access was denied.").to_string());
                ctx.request_repaint();
                return;
            }
        };
        let font_list = js_sys::Array::from(&fonts_val);
        let len = font_list.length();
        let mut loaded = 0usize;
        let mut total_bytes = 0usize;
        for i in 0..len.min(MAX_SYSTEM_FONTS_TRIED) {
            if loaded >= MAX_SYSTEM_FONTS || total_bytes >= MAX_SYSTEM_FONT_BYTES {
                log::warn!("local fonts: stopped after {loaded} fonts ({total_bytes} bytes)");
                break;
            }
            let font_data = font_list.get(i);
            let Ok(blob_fn) = js_sys::Reflect::get(&font_data, &wasm_bindgen::JsValue::from_str("blob")) else {
                continue;
            };
            if !blob_fn.is_function() {
                continue;
            }
            let Ok(blob_val) = js_sys::Function::from(blob_fn).call0(&font_data) else {
                continue;
            };
            let Ok(blob_js) = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::from(blob_val)).await else {
                continue;
            };
            let Ok(blob) = blob_js.dyn_into::<web_sys::Blob>() else {
                continue;
            };
            // Skip a face too big on its own or for what is left of the budget, before reading it.
            let size = blob.size().clamp(0.0, usize::MAX as f64) as usize;
            if size > wordcraft_fonts::MAX_FONT_FILE_BYTES || total_bytes.saturating_add(size) > MAX_SYSTEM_FONT_BYTES {
                continue;
            }
            let Ok(array_buffer) = wasm_bindgen_futures::JsFuture::from(blob.array_buffer()).await else {
                continue;
            };
            let bytes = js_sys::Uint8Array::new(&array_buffer).to_vec();
            if bytes.len() > wordcraft_fonts::MAX_FONT_FILE_BYTES {
                continue;
            }
            total_bytes = total_bytes.saturating_add(bytes.len());
            let ps_name = js_sys::Reflect::get(&font_data, &wasm_bindgen::JsValue::from_str("postscriptName"))
                .ok()
                .and_then(|v| v.as_string())
                .unwrap_or_else(|| format!("local-font-{i}"));
            let name = format!("{ps_name}.ttf");
            match wordcraft_fonts::FontDb::global().install_font(&name, &bytes) {
                Ok(_) => loaded += 1,
                Err(wordcraft_fonts::UserFontError::AlreadyAvailable(_)) => {}
                Err(e) => log::warn!("local font {name} skipped: {e}"),
            }
        }
        if loaded > 0 {
            let msg = wordcraft_ui_egui::i18n::fmt(wordcraft_ui_egui::i18n::t("Loaded {count} system fonts."), &[("count", &loaded.to_string())]);
            messages.borrow_mut().push(msg);
        } else {
            messages.borrow_mut().push(wordcraft_ui_egui::i18n::t("All system fonts are already available.").to_string());
        }
        ctx.request_repaint();
    });
}

/// Closing, reloading or leaving the tab with unsaved changes asks first. Browsers show their own
/// confirmation (a page can only ask for it), so there is no Save button: Cancel, then File › Save.
fn guard_unload(dirty: Rc<Cell<bool>>, files: Arc<BrowserFiles>) -> Result<(), String> {
    let window = web_sys::window().ok_or("no window")?;
    let on_unload = wasm_bindgen::closure::Closure::<dyn FnMut(web_sys::BeforeUnloadEvent)>::new(move |e: web_sys::BeforeUnloadEvent| {
        // A save still in the browser's picker hasn't written anything yet.
        if dirty.get() || files.pending_pick().is_some() {
            e.prevent_default();
            // Older browsers ask only when `returnValue` is set.
            e.set_return_value("unsaved changes");
        }
    });
    window.add_event_listener_with_callback("beforeunload", on_unload.as_ref().unchecked_ref()).map_err(|e| format!("{e:?}"))?;
    // The listener lives as long as the page.
    on_unload.forget();
    Ok(())
}

fn local_storage() -> Option<web_sys::Storage> {
    web_sys::window()?.local_storage().ok()?
}

/// Profile-specific Normal template bytes, base64 encoded independently of preferences.
struct NormalStore(String);

impl wordcraft_engine::normal_template::NormalStore for NormalStore {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        let Some(store) = local_storage() else { return Ok(None) };
        let Some(text) = store.get_item(&self.0).map_err(|e| format!("{e:?}"))? else { return Ok(None) };
        // Base64 is 4 bytes for every 3.
        if text.len() / 4 * 3 > wordcraft_engine::normal_template::MAX_TEMPLATE_BYTES {
            return Err("the stored Normal template is too large".into());
        }
        // Not base64 is damaged content, not an unreadable store: hand the raw text on so it fails to
        // parse and Set As Default replaces it (ADR 0002).
        Ok(Some(wordcraft_engine::cmd::insert::base64_decode(&text).unwrap_or_else(|| text.into_bytes())))
    }

    fn save(&self, bytes: &[u8]) -> Result<(), String> {
        let store = local_storage().ok_or("browser storage is unavailable")?;
        store.set_item(&self.0, &wordcraft_engine::cmd::insert::base64_encode(bytes)).map_err(|e| format!("browser storage refused it: {e:?}"))
    }

    fn reset(&self) -> Result<(), String> {
        let store = local_storage().ok_or("browser storage is unavailable")?;
        store.remove_item(&self.0).map_err(|e| format!("{e:?}"))
    }
}

/// The hidden iframe the last print loaded its PDF into.
const PRINT_FRAME_ID: &str = "wordcraft-print-frame";

/// Opens `bytes` (a PDF) as an object URL in a hidden iframe and calls the
/// iframe's own `print()` once it has finished loading — this is the
/// standard way to drive the browser's native print dialog on a PDF without
/// a download or a popup window the browser might block. The previous
/// print's iframe and object URL are removed first, so only one copy of the
/// document's PDF stays in the page (the last one may still be printing).
fn print_pdf(bytes: &[u8], ctx: egui::Context) -> Result<std::sync::mpsc::Receiver<Result<String, String>>, String> {
    // JsValue's Debug representation includes the whole JavaScript/WASM stack.
    // Show a bounded browser message so a print failure leaves the controls usable.
    let js = |e: wasm_bindgen::JsValue| {
        let message = js_sys::Reflect::get(&e, &wasm_bindgen::JsValue::from_str("message"))
            .ok()
            .and_then(|v| v.as_string())
            .or_else(|| e.as_string())
            .filter(|message| !message.trim().is_empty())
            .unwrap_or_else(|| "The browser could not open the PDF print dialog.".to_string());
        message.chars().take(512).collect::<String>()
    };
    let window = web_sys::window().ok_or("no window")?;
    let document = window.document().ok_or("no document")?;
    let body = document.body().ok_or("no body")?;

    if let Some(old) = document.get_element_by_id(PRINT_FRAME_ID) {
        if let Ok(frame) = old.clone().dyn_into::<web_sys::HtmlIFrameElement>() {
            let src = frame.src();
            if src.starts_with("blob:") {
                web_sys::Url::revoke_object_url(&src).ok();
            }
        }
        old.remove();
    }

    let parts = js_sys::Array::of1(&js_sys::Uint8Array::from(bytes));
    let opts = web_sys::BlobPropertyBag::new();
    opts.set_type("application/pdf");
    let blob = web_sys::Blob::new_with_u8_array_sequence_and_options(&parts, &opts).map_err(js)?;
    let url = web_sys::Url::create_object_url_with_blob(&blob).map_err(js)?;

    let iframe: web_sys::HtmlIFrameElement =
        match document.create_element("iframe").map_err(js).and_then(|e| e.dyn_into().map_err(|_| "not an iframe".to_string())) {
            Ok(f) => f,
            Err(e) => {
                web_sys::Url::revoke_object_url(&url).ok();
                return Err(e);
            }
        };
    iframe.set_id(PRINT_FRAME_ID);
    if let Err(e) = iframe.style().set_property("display", "none").map_err(js) {
        web_sys::Url::revoke_object_url(&url).ok();
        return Err(e);
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let reply = Rc::new(Cell::new(Some(tx)));

    // Both a blocked PDF navigation and a thrown print() must reach the UI. The
    // timeout also covers browsers that never emit load for a blocked PDF frame.
    let load_reply = reply.clone();
    let load_ctx = ctx.clone();
    let iframe_for_load = iframe.clone();
    let on_load = wasm_bindgen::closure::Closure::once_into_js(move || {
        iframe_for_load.set_onload(None);
        let Some(tx) = load_reply.take() else { return };
        let result = iframe_for_load
            .content_window()
            .ok_or_else(|| "the PDF print frame has no window".to_string())
            .and_then(|w| w.print().map_err(js))
            .map(|()| String::new());
        let _ = tx.send(result);
        load_ctx.request_repaint();
    });
    iframe.set_onload(Some(on_load.unchecked_ref()));
    let timeout_frame = iframe.clone();
    let timeout_url = url.clone();
    let timeout = wasm_bindgen::closure::Closure::once_into_js(move || {
        if let Some(tx) = reply.take() {
            // A timeout must not open a surprise dialog when a late load arrives.
            timeout_frame.set_onload(None);
            timeout_frame.remove();
            web_sys::Url::revoke_object_url(&timeout_url).ok();
            let _ = tx.send(Err("The PDF print frame did not load. Check browser permissions and the site's frame policy.".into()));
            ctx.request_repaint();
        }
    });
    // Register before attaching: the initial about:blank load is not our PDF.
    if let Err(e) = window.set_timeout_with_callback_and_timeout_and_arguments_0(timeout.unchecked_ref(), 25_000).map_err(js) {
        iframe.set_onload(None);
        web_sys::Url::revoke_object_url(&url).ok();
        return Err(e);
    }
    iframe.set_src(&url);
    if let Err(e) = body.append_child(&iframe).map_err(js) {
        iframe.set_onload(None);
        iframe.remove();
        web_sys::Url::revoke_object_url(&url).ok();
        return Err(e);
    }
    Ok(rx)
}
