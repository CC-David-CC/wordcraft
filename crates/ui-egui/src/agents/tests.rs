//! Agents in the open window (`agents.rs`): the agent link follows the person's consent (File ›
//! Options › Agents without the suite's flag, the launcher's switch with it), and what
//! agents do reads and writes only inside their folders. The link, the switch and the Agents page
//! have their own tests in craft-automation.

use std::path::{Path, PathBuf};
use std::time::Duration;

use craft::automation::agents::{AgentLink, AgentSwitch, CONNECTION_FILE, find_window};
use craft::automation::client::ControlClient;
use craft::automation::control::{ControlRequest, Reply};
use serde_json::json;
use wordcraft_engine::file_access::AutomationRoots;

use super::Agents;
use crate::{Services, WordApp, control};

/// A fresh folder, removed when dropped.
struct Folder(PathBuf);

impl Folder {
    fn new(tag: &str) -> Self {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("wordcraft-agents-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn settings(&self) -> PathBuf {
        self.0.join("settings")
    }

    fn agent_folder(&self) -> PathBuf {
        self.0.join("Agents").join("WordCraft")
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// An app whose agent link keeps its files in `dir`'s settings folder and whose default agent
/// folder is in `dir`, with `switch` as the launcher's switch.
fn linked(dir: &Folder, switch: AgentSwitch) -> WordApp {
    let link = AgentLink::new(Some(dir.settings()), "WordCraft test");
    let agents = Agents::new(link, switch).with_default_folder(Some(dir.agent_folder()));
    let mut app = WordApp::new(wordcraft_engine::Session::new(wordcraft_doc::Document::new()), Services::default()).with_agents(agents);
    app.fonts_frames = 2;
    app
}

impl Agents {
    /// A confined link for ordinary UI passes without starting a server.
    pub(crate) fn confined_for_test() -> Self {
        let mut agents = Self::new(AgentLink::new(None, "WordCraft test"), AgentSwitch::fixed(true, true));
        agents.roots = Some(AutomationRoots::none());
        agents
    }
}

fn port(app: &WordApp) -> Option<u16> {
    app.agents.as_ref().and_then(|agents| agents.status().port)
}

fn set_switch(app: &mut WordApp, switch: AgentSwitch) {
    if let Some(agents) = app.agents.as_mut() {
        agents.switch = switch;
    }
}

/// With the AI-MCP flag the launcher's switch alone starts the agent link and publishes where it
/// listens; turning it off there stops it and removes the file, with no restart.
#[test]
fn the_launcher_switch_starts_and_stops_the_agent_link() {
    let dir = Folder::new("switch");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, false));
    app.sync_agents(&ctx);
    assert!(port(&app).is_none() && app.control.is_none(), "off in the launcher: nothing listens");
    assert!(!dir.settings().join(CONNECTION_FILE).exists());

    set_switch(&mut app, AgentSwitch::fixed(true, true));
    app.sync_agents(&ctx);
    let on = port(&app);
    assert!(on.is_some() && app.control.is_some(), "on in the launcher: the link serves");
    assert!(dir.settings().join(CONNECTION_FILE).is_file(), "and says where");
    let roots = app.agent_roots().expect("agent requests are confined");
    assert!(roots.write_root().is_some_and(|root| root.ends_with("WordCraft")), "to the agent folder");
    app.sync_agents(&ctx);
    assert_eq!(port(&app), on, "no change, no restart");
    assert_eq!(app.agent_link_json()["port"], json!(on));

    set_switch(&mut app, AgentSwitch::fixed(true, false));
    app.sync_agents(&ctx);
    assert!(port(&app).is_none() && app.control.is_none() && app.agent_roots().is_none(), "off again: it stops");
    assert!(!dir.settings().join(CONNECTION_FILE).exists(), "and the file goes");
}

/// Without the AI-MCP flag the launcher's list means nothing: until the person lets agents in,
/// they stay out.
#[test]
fn without_the_flag_agents_stay_out() {
    let dir = Folder::new("flag");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(false, true));
    app.sync_agents(&ctx);
    assert!(port(&app).is_none() && app.control.is_none());
}

/// Without the AI-MCP flag, File › Options › Agents › Let AI agents use this window starts the same
/// agent link the launcher's switch does (port, connection file, agent folder) and turning it off
/// stops it; with the flag it counts for nothing, the launcher's switch decides.
#[test]
fn without_the_flag_the_persons_consent_starts_and_stops_the_agent_link() {
    let dir = Folder::new("consent");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(false, false));
    app.ui.integrations.connect_agents = true;
    app.sync_agents(&ctx);
    assert!(port(&app).is_some() && app.control.is_some(), "let in: the link serves");
    assert!(find_window(&dir.settings(), "WordCraft").unwrap().is_some(), "and `wordcraft-cli mcp` finds it");
    let roots = app.agent_roots().expect("agent requests are confined");
    assert!(roots.write_root().is_some_and(|root| root.ends_with("WordCraft")), "to the agent folder");

    app.ui.integrations.connect_agents = false;
    app.sync_agents(&ctx);
    assert!(port(&app).is_none() && app.control.is_none() && app.agent_roots().is_none(), "off again: it stops");
    assert!(!dir.settings().join(CONNECTION_FILE).exists(), "and the file goes");

    app.ui.integrations.connect_agents = true;
    set_switch(&mut app, AgentSwitch::fixed(true, false));
    app.sync_agents(&ctx);
    assert!(port(&app).is_none() && app.control.is_none(), "with the flag the launcher's switch decides");
}

/// End to end over the agent link's port, token file and challenge handshake: an agent's save goes
/// into the agent folder and is refused outside it.
#[test]
fn an_agent_saves_inside_its_folder_and_is_refused_outside() {
    let dir = Folder::new("save");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    app.sync_agents(&ctx);
    let window = find_window(&dir.settings(), "WordCraft").unwrap().expect("the window accepts agents");
    let addr = window.addr().parse().unwrap();
    let token = window.token.clone();
    let inside = dir.agent_folder().join("inside.docx");
    let outside = dir.0.join("outside.docx");
    let (to_inside, to_outside) = (inside.clone(), outside.clone());
    let agent = std::thread::spawn(move || {
        let mut client = ControlClient::connect_challenged(addr, &token).unwrap();
        let save = |client: &mut ControlClient, path: &Path| client.call("engine.execute", json!({"command": "file.save", "params": {"path": path}}));
        (save(&mut client, &to_inside), save(&mut client, &to_outside))
    });
    while !agent.is_finished() {
        app.control_logic(&ctx);
        std::thread::sleep(Duration::from_millis(5));
    }
    let (saved, refused) = agent.join().unwrap();
    assert!(saved.is_ok(), "{saved:?}");
    assert!(inside.is_file());
    assert!(refused.is_err_and(|e| e.contains("outside")), "refused outside the agent folder");
    assert!(!outside.exists());
}

/// A key an agent sends acts for the agent: its Ctrl+S doesn't save a document outside the agent
/// folder. The person's own save of the same document does.
#[test]
fn an_agents_shortcut_saves_only_inside_its_folder() {
    let dir = Folder::new("keys");
    let outside = dir.0.join("person.docx");
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    app.run("document.setText", json!({"text": "Seed"})).unwrap();
    app.session.path = Some(outside.clone());
    let mut h = crate::test_harness::builder().with_size(egui::vec2(1440.0, 900.0)).build_ui_state(
        |ui, a: &mut WordApp| {
            let ctx = ui.ctx().clone();
            crate::test_harness::logic(&ctx, a);
            a.ui(ui);
        },
        app,
    );
    let frames = |h: &mut egui_kittest::Harness<'_, WordApp>, n: usize| {
        for _ in 0..n {
            let ctx = h.ctx.clone();
            craft::ui::shell::embed::before_input(&ctx, |out| h.state_mut().frame_input(out));
            h.step();
        }
    };
    frames(&mut h, 6);
    assert!(h.state().agent_roots().is_some(), "the agent link serves");
    let ctx = h.ctx.clone();
    h.state_mut().canvas.focus_page(&ctx);
    frames(&mut h, 4);
    let (req, _reply) = ControlRequest::new("ui.key", json!({"key": "S", "command": true}));
    let queued = control::handle(h.state_mut(), &ctx, &req);
    if let Reply::Done(v) = &queued {
        panic!("the key is queued, not answered: {v}");
    }
    frames(&mut h, 8);
    assert!(!outside.exists(), "the agent's Ctrl+S saved nothing outside its folder");

    h.state_mut().run("file.save", json!({})).unwrap();
    assert!(outside.is_file(), "the person's own save writes it");
}

/// A request `wordcraft-cli mcp` sent for its roots runs only while they are the roots the window
/// confines agents to now, whatever the settings file says (RFC-0015 §6): other roots, or a window
/// with none, refuse it before it runs. The roots are taken out of the parameters either way, and a
/// request without them (a `--control` script, the launcher's route) is left as it is.
#[test]
fn a_request_runs_only_for_the_roots_the_window_confines_agents_to() {
    use crate::app::bind_agent_roots;
    let base = std::env::temp_dir().join(format!("wordcraft-bound-roots-{}", std::process::id()));
    let (mine, other) = (base.join("mine"), base.join("other"));
    std::fs::create_dir_all(&mine).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let active = AutomationRoots::new(Some(&mine), Some(&mine)).unwrap().unwrap();
    let shown = |p: Option<&Path>| p.unwrap().to_string_lossy().into_owned();
    let (read, write) = (shown(active.read_root()), shown(active.write_root()));
    let other = AutomationRoots::new(Some(&other), Some(&other)).unwrap().unwrap();
    let elsewhere = shown(other.write_root());

    let mut params = serde_json::json!({"command": "file.save", "agentRoots": {"read": read, "write": write}});
    assert!(bind_agent_roots(&mut params, Some(&active)).is_ok(), "its own roots");
    assert_eq!(params, serde_json::json!({"command": "file.save"}), "taken out before the request runs");
    for (r, w) in [(&read, &elsewhere), (&elsewhere, &write), (&elsewhere, &elsewhere)] {
        let mut params = serde_json::json!({"agentRoots": {"read": r, "write": w}});
        assert!(bind_agent_roots(&mut params, Some(&active)).is_err(), "read {r}, write {w}");
    }
    let mut params = serde_json::json!({"agentRoots": {"read": read}});
    assert!(bind_agent_roots(&mut params, Some(&active)).is_err(), "a root left out");
    let mut params = serde_json::json!({"agentRoots": {"read": read, "write": write}});
    assert!(bind_agent_roots(&mut params, None).is_err(), "a window with no agent folders");
    let mut params = serde_json::json!({"command": "file.save"});
    assert!(bind_agent_roots(&mut params, None).is_ok() && params == serde_json::json!({"command": "file.save"}), "no roots sent");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn agent_selection_never_replaces_the_typists_caret() {
    let dir = Folder::new("writer");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    let send = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (request, _reply) = ControlRequest::new("engine.execute", json!({"command": command, "params": params}));
        matches!(control::handle_agent(app, &ctx, &request), Reply::Done(result) if result["ok"] == true)
    };
    app.session.run("text.insert", &json!({"text":"First line."})).unwrap();
    let before = app.session.sel.clone();
    assert!(send(&mut app, "select.text", json!({"text":"First","occurrence":1})));
    assert_eq!(app.session.sel, before);
    app.session.run("text.insert", &json!({"text":" Human."})).unwrap();
    assert!(!send(&mut app, "text.insert", json!({"text":"Stale."})));
    assert!(send(&mut app, "caret.docEnd", json!({})));
    assert!(send(&mut app, "text.newParagraph", json!({})));
    assert!(send(&mut app, "text.insert", json!({"text":"Agent."})));
    assert_eq!(app.session.doc.plain_text(wordcraft_doc::StoryRef::Body), "First line. Human.\nAgent.");
}

#[test]
fn agent_formatting_follows_the_selected_paragraph_and_rejects_a_stale_target() {
    let dir = Folder::new("format");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    let send = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (request, _reply) = ControlRequest::new("engine.execute", json!({"command": command, "params": params}));
        let Reply::Done(result) = control::handle_agent(app, &ctx, &request) else { panic!("expected a synchronous reply") };
        result
    };
    app.session.run("edit.pasteText", &json!({"text":"Title\nPlain body"})).unwrap();
    let human = app.session.sel.clone();
    assert_eq!(send(&mut app, "select.text", json!({"text":"Title"}))["ok"], true);
    assert_eq!(send(&mut app, "para.style", json!({"style":"Heading 1"}))["ok"], true);
    assert_eq!(send(&mut app, "format.bold", json!({"value":true}))["ok"], true);
    let heading = send(&mut app, "format.state", json!({}));
    assert_eq!(heading["result"]["bold"], true);
    assert_eq!(heading["result"]["style"], "Heading1");
    assert_eq!(app.session.sel, human);
    let body = app.session.run("format.state", &json!({})).unwrap();
    assert_eq!(body["bold"], false);
    assert_ne!(body["style"], "Heading1");
    assert_eq!(send(&mut app, "select.text", json!({"text":"Plain body"}))["ok"], true);
    let plain = send(&mut app, "format.state", json!({}));
    assert_eq!(plain["result"]["bold"], false);
    assert_eq!(plain["result"]["style"], body["style"]);
    assert_eq!(app.session.sel, human);

    app.session.run("text.insert", &json!({"text":"!"})).unwrap();
    let after = app.session.sel.clone();
    let rev = app.session.rev();
    assert_eq!(send(&mut app, "format.state", json!({}))["ok"], false);
    assert_eq!(send(&mut app, "para.style", json!({"style":"Heading 1"}))["ok"], false);
    assert_eq!(app.session.sel, after);
    assert_eq!(app.session.rev(), rev);
    assert_eq!(send(&mut app, "select.text", json!({"text":"Title"}))["ok"], true);
    assert_eq!(send(&mut app, "format.state", json!({}))["result"]["bold"], true);
    assert_eq!(app.session.sel, after);
}

#[test]
fn agent_caret_and_paragraph_alignment_use_the_same_selection_as_style() {
    let dir = Folder::new("agent-caret-format");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    let send = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (request, _reply) = ControlRequest::new("engine.execute", json!({"command": command, "params": params}));
        let Reply::Done(result) = control::handle_agent(app, &ctx, &request) else { panic!("expected a synchronous reply") };
        assert_eq!(result["ok"], true, "{command}: {result}");
    };
    app.session.run("edit.pasteText", &json!({"text":"Same\nSame\nBody"})).unwrap();
    let human = app.session.sel.clone();
    send(&mut app, "caret.set", json!({"pos":{"story":"body","path":[1],"off":0}}));
    assert_eq!(app.session.sel, human);
    send(&mut app, "para.style", json!({"style":"Title"}));
    send(&mut app, "para.align", json!({"value":"right"}));
    assert_eq!(app.session.sel, human);
    let doc = app.session.run("document.inspect", &json!({})).unwrap();
    let blocks = &doc["blocks"];
    assert_eq!(blocks[1]["style"], "Title");
    assert_eq!(blocks[1]["props"]["align"], "right");
    for index in [0, 2] {
        assert_ne!(blocks[index]["style"], "Title");
        assert_ne!(blocks[index]["props"]["align"], "right");
    }
}

#[test]
fn agent_document_list_omits_the_start_screen_without_enabling_a_switch() {
    let dir = Folder::new("start");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    app.ui.start_screen = true;
    assert!(app.start_screen());
    assert!(!app.has_document());
    let placeholder = app.session.document_id();
    let ask = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (request, _reply) = ControlRequest::new("engine.execute", json!({"command":command, "params":params}));
        let Reply::Done(result) = control::handle_agent(app, &ctx, &request) else { panic!("expected a synchronous reply") };
        result
    };
    let empty = ask(&mut app, "view.switchWindows", json!({}));
    assert_eq!(empty["ok"], true);
    assert_eq!(empty["result"]["documents"], json!([]));
    assert_eq!(ask(&mut app, "view.switchWindows", json!({"id":placeholder}))["ok"], false);
    assert!(!app.has_document());
    assert_eq!(ask(&mut app, "file.new", json!({}))["ok"], true);
    let opened = ask(&mut app, "view.switchWindows", json!({}));
    assert_eq!(opened["result"]["documents"].as_array().unwrap().len(), 1);
    assert_eq!(opened["result"]["documents"][0]["id"], app.session.document_id());
}

#[test]
fn agent_lines_units_and_columns_use_the_writers_paragraph() {
    use wordcraft_doc::Pos;
    let dir = Folder::new("writer-ranges");
    let ctx = crate::test_harness::context();
    let send = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (req, _reply) = ControlRequest::new("engine.execute", json!({"command":command,"params":params}));
        let Reply::Done(result) = control::handle_agent(app, &ctx, &req) else { panic!("expected a synchronous reply") };
        result
    };
    let start = Pos::body(1, 0);
    let end = Pos::body(1, 4);
    let past = Pos::body(99, 0);
    for (command, valid, invalid) in [
        ("select.line", json!({"pos":start}), json!({"pos":past})),
        ("select.dragUnit", json!({"unit":"word","start":start,"end":end,"pos":start}), json!({"unit":"word","start":start,"end":past,"pos":start})),
        ("select.column", json!({"anchor":start,"focus":end}), json!({"anchor":start,"focus":past})),
    ] {
        let mut app = linked(&dir, AgentSwitch::fixed(true, true));
        app.session.run("edit.pasteText", &json!({"text":"Same\nSame\nBody"})).unwrap();
        let human = app.session.sel.clone();
        assert_eq!(send(&mut app, "caret.set", json!({"pos":{"block":0}}))["ok"], true);
        assert_eq!(send(&mut app, command, valid)["ok"], true, "{command}");
        assert_eq!(app.session.sel, human);
        assert_eq!(send(&mut app, command, invalid)["ok"], false, "{command}");
        assert_eq!(app.session.sel, human);
        assert_eq!(send(&mut app, "para.style", json!({"style":"Title"}))["ok"], true);
        let doc = app.session.run("document.inspect", &json!({})).unwrap();
        let blocks = &doc["blocks"];
        assert_ne!(blocks[0]["style"], "Title");
        assert_eq!(blocks[1]["style"], "Title", "{command}");
        assert_ne!(blocks[2]["style"], "Title");
        assert_eq!(app.session.sel, human);
        app.session.run("text.insert", &json!({"text":"!"})).unwrap();
        let after = app.session.sel.clone();
        assert_eq!(send(&mut app, "select.line", json!({}))["ok"], false);
        assert_eq!(send(&mut app, "select.column", json!({"on":true}))["ok"], false);
        assert_eq!(app.session.sel, after);
    }
}

#[test]
fn agent_column_keeps_each_rows_selection_for_the_next_command() {
    use wordcraft_doc::Pos;
    let dir = Folder::new("writer-column");
    let ctx = crate::test_harness::context();
    let mut app = linked(&dir, AgentSwitch::fixed(true, true));
    let send = |app: &mut WordApp, command: &str, params: serde_json::Value| {
        let (req, _reply) = ControlRequest::new("engine.execute", json!({"command":command,"params":params}));
        let Reply::Done(result) = control::handle_agent(app, &ctx, &req) else { panic!("expected a synchronous reply") };
        assert_eq!(result["ok"], true, "{command}: {result}");
        result["result"].clone()
    };
    app.session.run("edit.pasteText", &json!({"text":"North\nNorth\nBody"})).unwrap();
    let human = app.session.sel.clone();
    let result = send(&mut app, "select.column", json!({"anchor":Pos::body(0,1),"focus":Pos::body(1,3)}));
    assert_eq!(result["rows"], json!(["or", "or"]));
    let selected = send(&mut app, "document.selection", json!({}));
    assert_eq!(selected["text"], "or\nor");
    assert_eq!(app.session.sel, human);
    assert!(app.session.column_segments().is_none());
    send(&mut app, "caret.set", json!({"pos":Pos::body(0,1)}));
    assert_eq!(send(&mut app, "document.selection", json!({}))["text"], "");
    assert_eq!(app.session.sel, human);
}
