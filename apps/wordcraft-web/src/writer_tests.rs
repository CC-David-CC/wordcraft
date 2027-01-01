//! Exercise the same editing commands and view exchange as the browser.
use super::*;
use wordcraft_doc::Document;

fn send(w: &mut Writer, s: &mut Session, action: &str, args: Value) -> Result<Value, &'static str> {
    let req = json!({"owner":"one","doc":s.document_id().to_string(),"revision":w.revision.to_string(),"action":action,"args":args});
    w.apply(s, &req)
}

fn start(text: &str) -> (Writer, Session) {
    let mut s = Session::new(Document::new());
    assert!(s.run("edit.pasteText", &json!({"text":text})).is_ok());
    let mut w = Writer::default();
    assert!(send(&mut w, &mut s, "begin", json!({})).is_ok());
    assert_eq!(w.owner(), "one");
    assert_eq!(w.point(), s.doc.end_of(StoryRef::Body));
    (w, s)
}

#[test]
fn independent_selection_and_multiline_rebase() {
    let (mut w, mut s) = start("café");
    let original = Selection { anchor: Pos::body(0, 5), focus: Pos::body(0, 2) };
    s.set_selection(original.clone());
    assert!(send(&mut w, &mut s, "start", json!({})).is_ok());
    assert_eq!(s.sel, original);
    assert!(send(&mut w, &mut s, "insert", json!({"text":"one\né "})).is_ok());
    assert_eq!(s.selected_text(), "fé");
    assert_eq!(s.sel.focus, Pos::body(1, 5));
    assert_eq!(s.sel.anchor, Pos::body(1, 8));
    assert_eq!(w.point(), Pos::body(1, 3));
}

#[test]
fn stale_replace_never_uses_the_persons_selection() {
    let (mut w, mut s) = start("Draft words");
    let range = Selection { anchor: Pos::body(0, 0), focus: Pos::body(0, 5) };
    assert!(send(&mut w, &mut s, "select", json!({"range":range,"text":"Draft"})).is_ok());
    s.set_selection(range);
    assert!(s.run("edit.pasteText", &json!({"text":"Final"})).is_ok());
    let mine = Selection { anchor: Pos::body(0, 6), focus: Pos::body(0, 11) };
    s.set_selection(mine.clone());
    let old = w.revision;
    let changed = send(&mut w, &mut s, "replace", json!({"text":"Lost"}));
    assert!(changed.is_ok_and(|v| v["changed"] == true));
    assert_ne!(w.revision, old);
    assert_eq!(s.sel, mine);
    assert!(send(&mut w, &mut s, "replace", json!({"text":"Lost"})).is_err());
    let body = send(&mut w, &mut s, "read-body", json!({}));
    assert!(body.is_ok_and(|v| v["data"]["text"] == "Final words"));
    assert_eq!(s.sel, mine);
    assert!(send(&mut w, &mut s, "insert", json!({"text":"!"})).is_ok());
    assert_eq!(s.selected_text(), "words");
}

#[test]
fn shared_history_and_rejection_preserve_focus() {
    let (mut w, mut s) = start("First");
    assert!(s.set_shared_history(true));
    s.set_selection(Selection::caret(Pos::body(0, 2)));
    let mine = s.sel.clone();
    for action in ["edit.pasteText", "replace", "bold", "read-selection", "file.save"] {
        assert!(send(&mut w, &mut s, action, json!({})).is_err());
        assert_eq!(s.sel, mine);
    }
    assert!(send(&mut w, &mut s, "insert", json!({"text":" + second"})).is_ok());
    assert_eq!(s.sel, mine);
    assert!(send(&mut w, &mut s, "undo", json!({})).is_ok());
    assert_eq!(s.sel, mine);
    assert!(s.run("edit.redo", &json!({})).is_ok());
    let body = send(&mut w, &mut s, "read-body", json!({}));
    assert!(body.is_ok_and(|v| v["refreshed"] == true && v["data"]["text"] == "First + second"));
    let other = json!({"doc":s.document_id().to_string(),"owner":"two","action":"undo"});
    assert!(w.apply(&mut s, &other).is_err());
    s.set_document(Document::new());
    assert!(send(&mut w, &mut s, "undo", json!({})).is_err());
}

fn call(w: &mut Writer, s: &mut Session, name: &str, a: Value) -> Value {
    let result = send(w, s, "mcp", json!({"name":name,"arguments":a}));
    assert!(result.is_ok(), "{result:?}");
    result.unwrap_or_default()
}

#[test]
fn native_tool_batch_preserves_human_view_and_rebases_utf8() {
    let (mut w, mut s) = start("Team Update\ncafé");
    let user = Selection { anchor: Pos::body(1, 5), focus: Pos::body(1, 2) };
    s.set_selection(user.clone());
    let a = call(&mut w, &mut s, "select_text", json!({"text":"Team Update"}));
    assert_eq!(a["data"]["isError"], false, "{a}");
    assert_eq!(s.sel, user);
    let b = call(
        &mut w,
        &mut s,
        "batch",
        json!({"commands":[
            {"command":"format.set","params":{"props":{"bold":true}}},
            {"command":"caret.docStart"},
            {"command":"text.insert","params":{"text":"Start\n","paragraphs":true}}
        ]}),
    );
    assert_eq!(b["data"]["isError"], false, "{b}");
    assert_eq!(s.selected_text(), "fé");
    assert_eq!(s.sel.anchor, Pos::body(2, 5));
    assert_eq!(s.sel.focus, Pos::body(2, 2));
    let inspect = call(&mut w, &mut s, "inspect_document", json!({}));
    let doc: Value = serde_json::from_str(inspect["data"]["content"][0]["text"].as_str().unwrap_or_default()).unwrap_or_default();
    assert_eq!(doc["blocks"][1]["text"], "Team Update", "{doc}");
    assert_eq!(doc["blocks"][1]["runs"][0]["props"]["bold"], true);
    assert_eq!(s.selected_text(), "fé");
}

#[test]
fn native_tool_stale_undo_and_forbidden_commands_are_isolated() {
    let (mut w, mut s) = start("First line.\nLast line.");
    assert_eq!(call(&mut w, &mut s, "select_text", json!({"text":"First"}))["selected"], true);
    assert!(s.run("text.insert", &json!({"raw":true,"text":" HUMAN"})).is_ok());
    let mine = s.sel.clone();
    assert_eq!(call(&mut w, &mut s, "type_text", json!({"text":"lost"}))["changed"], true);
    assert_eq!(s.sel, mine);
    let answer = call(&mut w, &mut s, "get_text", json!({}));
    let text = answer["data"]["content"][0]["text"].as_str().unwrap_or_default();
    assert!(text.contains("First line.") && text.contains("Last line. HUMAN"), "{text}");
    let rev = s.rev();
    for (name, args) in [
        ("save_document", json!({"path":"bad.docx"})),
        ("type_text", json!({"text":"Lost","doc":999999})),
        ("execute", json!({"command":"file.open","params":{"path":"bad.docx"}})),
        ("execute", json!({"command":"edit.paste"})),
        ("execute", json!({"command":"view.switchWindows"})),
        ("batch", json!({"commands":[{"command":"file.save"},{"command":"text.insert","params":{"text":"Lost"}}]})),
        ("click", json!({"x":3,"y":4})),
        ("key", json!({"key":"S","ctrl":true})),
        ("made_up", json!({})),
    ] {
        let r = call(&mut w, &mut s, name, args);
        assert_eq!(r["data"]["isError"], true, "{name}: {r}");
        assert_eq!(s.rev(), rev);
        assert_eq!(s.sel, mine);
    }
    assert_eq!(call(&mut w, &mut s, "type_text", json!({"text":" Agent"}))["data"]["isError"], false);
    for key in ["Z", "Y"] {
        assert_eq!(call(&mut w, &mut s, "key", json!({"ctrl":true,"key":key}))["data"]["isError"], false);
        assert!(
            s.run("document.text", &json!({}))
                .is_ok_and(|v| v["text"].as_str().is_some_and(|t| t.contains("HUMAN") && t.contains("Agent") == (key == "Y")))
        );
    }
}

#[test]
fn native_table_and_page_render_leave_the_human_selection_alone() {
    let (mut w, mut s) = start("Orders\nPersonal note");
    let mine = Selection { anchor: Pos::body(1, 0), focus: Pos::body(1, 8) };
    s.set_selection(mine);
    assert_eq!(call(&mut w, &mut s, "execute", json!({"command":"caret.docStart"}))["data"]["isError"], false);
    let insert = call(&mut w, &mut s, "insert_table", json!({"values":[["Orders","Count"],["Shipped","12"]],"header":true}));
    assert_eq!(insert["data"]["isError"], false, "{insert}");
    assert_eq!(s.selected_text(), "Personal");
    let result = call(&mut w, &mut s, "render_page", json!({"page":1,"scale":0.25}));
    assert_eq!(result["data"]["content"][0]["mimeType"], "image/png");
    assert_eq!(s.selected_text(), "Personal");
}

#[test]
fn separate_and_shared_history_are_two_views_of_the_same_edits() {
    let (mut w, mut s) = start("First");
    assert!(!s.shared_history());
    assert!(send(&mut w, &mut s, "insert", json!({"text":" agent"})).is_ok());
    s.set_selection(Selection::caret(Pos::body(0, 0)));
    s.run("edit.pasteText", &json!({"text":"Human "})).expect("human insert");
    let read = |w: &mut Writer, s: &mut Session| send(w, s, "read-body", json!({})).expect("body")["data"]["text"].clone();
    assert_eq!(read(&mut w, &mut s), "Human First agent");
    send(&mut w, &mut s, "undo", json!({})).expect("agent undo");
    assert_eq!(read(&mut w, &mut s), "Human First");
    s.run("edit.undo", &json!({})).expect("human undo");
    assert_eq!(read(&mut w, &mut s), "First");
    send(&mut w, &mut s, "redo", json!({})).expect("agent redo");
    assert_eq!(read(&mut w, &mut s), "First agent");
    s.run("edit.redo", &json!({})).expect("human redo");
    assert_eq!(read(&mut w, &mut s), "Human First agent");
    assert!(s.set_shared_history(true));
    send(&mut w, &mut s, "undo", json!({})).expect("shared undo");
    assert_eq!(read(&mut w, &mut s), "First agent");
    assert!(s.set_shared_history(false));
    send(&mut w, &mut s, "redo", json!({})).expect("redo the undo after changing mode");
    assert_eq!(read(&mut w, &mut s), "Human First agent");
}

#[test]
fn undo_human_edit_is_bound_to_a_fresh_inspection_and_redo_stays_human() {
    let (mut w, mut s) = start("First");
    let inspect = |w: &mut Writer, s: &mut Session| {
        let v = call(w, s, "inspect_document", json!({}));
        let doc: Value = serde_json::from_str(v["data"]["content"][0]["text"].as_str().unwrap()).unwrap();
        doc["latestHumanEdit"]["editId"].clone()
    };
    let stale = inspect(&mut w, &mut s);
    s.run("edit.pasteText", &json!({"text":" human"})).unwrap();
    assert_eq!(call(&mut w, &mut s, "inspect_document", json!({}))["changed"], true);
    let id = inspect(&mut w, &mut s);
    assert_ne!(id, stale);
    let undo = |w: &mut Writer, s: &mut Session, id: &Value| call(w, s, "undo_human_edit", json!({"editId":id}))["data"]["isError"].clone();
    let before = s.rev();
    assert_eq!(undo(&mut w, &mut s, &stale), true);
    assert_eq!(before, s.rev());
    assert_eq!(undo(&mut w, &mut s, &id), false);
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "First");
    assert_eq!(undo(&mut w, &mut s, &id), true);
    assert!(!s.shared_history());
    s.run("edit.redo", &json!({})).unwrap();
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "First human");
}

#[test]
fn overlapping_replacement_does_not_consume_the_human_history() {
    let (mut w, mut s) = start("red");
    call(&mut w, &mut s, "select_text", json!({"text":"red"}));
    assert_eq!(call(&mut w, &mut s, "type_text", json!({"text":"blue"}))["data"]["isError"], false);
    let rev = s.rev();
    assert!(s.run("edit.undo", &json!({})).is_err());
    assert_eq!(s.rev(), rev);
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "blue");
    send(&mut w, &mut s, "undo", json!({})).unwrap();
    s.run("edit.undo", &json!({})).unwrap();
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "");
}

#[test]
fn cancelling_a_shared_gesture_keeps_agent_edits_and_earlier_human_history() {
    let (mut w, mut s) = start("First");
    assert!(s.set_shared_history(true));
    let mark = s.undo_mark();
    s.set_selection(Selection::caret(Pos::body(0, 0)));
    s.run("edit.pasteText", &json!({"text":"Human "})).unwrap();
    send(&mut w, &mut s, "read-body", json!({})).unwrap();
    send(&mut w, &mut s, "insert", json!({"text":" agent"})).unwrap();
    s.merge_undo_since(mark);
    s.revert_since(mark);
    assert!(s.shared_history());
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "First agent");
    assert_eq!(s.history_author(false), Some(true));
    s.run("edit.undo", &json!({})).unwrap();
    assert_eq!(s.run("document.text", &json!({})).unwrap()["text"], "First");
    assert_eq!(s.history_author(false), Some(false));
}

#[test]
fn agent_formatting_matches_the_linked_selection_without_taking_the_human_cursor() {
    let (mut w, mut s) = start("Title\nPlain body");
    let human = s.sel.clone();
    let state = |w: &mut Writer, s: &mut Session| {
        let v = call(w, s, "execute", json!({"command":"format.state"}));
        assert_eq!(v["data"]["isError"], false, "{v}");
        serde_json::from_str::<Value>(v["data"]["content"][0]["text"].as_str().unwrap()).unwrap()
    };
    assert_eq!(state(&mut w, &mut s)["bold"], false);
    assert_eq!(call(&mut w, &mut s, "select_text", json!({"text":"Title"}))["selected"], true);
    for (cmd, params) in [("para.style", json!({"style":"Heading 1"})), ("format.bold", json!({"value":true}))] {
        let v = call(&mut w, &mut s, "execute", json!({"command":cmd,"params":params}));
        assert_eq!(v["data"]["isError"], false, "{v}");
        assert_eq!(s.sel, human);
    }
    let title = state(&mut w, &mut s);
    assert_eq!(title["bold"], true);
    assert_eq!(title["style"], "Heading1");
    let body = s.run("format.state", &json!({})).unwrap();
    assert_eq!(body["bold"], false);
    assert_ne!(body["style"], "Heading1");
    assert_eq!(call(&mut w, &mut s, "select_text", json!({"text":"Plain body"}))["selected"], true);
    assert_eq!(state(&mut w, &mut s)["bold"], false);
    assert_eq!(s.sel, human);
    s.run("text.insert", &json!({"text":"!"})).unwrap();
    let mine = s.sel.clone();
    let rev = s.rev();
    let reply = call(&mut w, &mut s, "execute", json!({"command":"para.style","params":{"style":"Heading 1"}}));
    assert_eq!(reply["changed"], true);
    assert_eq!(s.rev(), rev);
    assert_eq!(s.sel, mine);
    assert_eq!(state(&mut w, &mut s)["bold"], false);
}

#[test]
fn paragraph_commands_share_the_agent_position_and_preserve_the_human_selection() {
    for (command, params) in [
        ("caret.set", json!({"pos":Pos::body(1, 0)})),
        ("select.range", json!({"anchor":Pos::body(1, 0),"focus":Pos::body(1, 4)})),
        ("select.text", json!({"text":"Same","occurrence":2})),
        ("select.line", json!({"pos":Pos::body(1,0)})),
        ("select.dragUnit", json!({"unit":"word","start":Pos::body(1,0),"end":Pos::body(1,4),"pos":Pos::body(1,0)})),
        ("select.column", json!({"anchor":Pos::body(1,0),"focus":Pos::body(1,4)})),
    ] {
        let (mut w, mut s) = start("Same\nSame\nBody");
        let human = s.sel.clone();
        for (id, args) in [(command, params), ("para.style", json!({"style":"Title"})), ("para.align", json!({"value":"right"}))] {
            let result = call(&mut w, &mut s, "execute", json!({"command":id,"params":args}));
            assert_eq!(result["data"]["isError"], false, "{result}");
            assert_eq!(s.sel, human);
        }
        let doc = s.run("document.inspect", &json!({})).unwrap();
        let blocks = &doc["blocks"];
        assert_eq!(blocks[1]["style"], "Title");
        assert_eq!(blocks[1]["props"]["align"], "right");
        for index in [0, 2] {
            assert_ne!(blocks[index]["style"], "Title");
            assert_ne!(blocks[index]["props"]["align"], "right");
        }
        let point = w.point();
        let refused = call(&mut w, &mut s, "execute", json!({"command":"caret.set","params":{"pos":Pos::body(20, 0)}}));
        assert_eq!(refused["data"]["isError"], true);
        assert_eq!(w.point(), point);
        assert_eq!(s.sel, human);
    }
}

#[test]
fn body_only_selections_reject_bad_positions_before_formatting() {
    let (mut w, mut s) = start("Same\nSame\nBody");
    let human = s.sel.clone();
    let start = Pos::body(1, 0);
    let end = Pos::body(1, 4);
    let stale = Pos::body(99, 0);
    let foreign = json!({"story":{"part":1},"path":[0],"off":0});
    for (id, params) in [
        ("caret.set", json!({"pos":{"block":0,"off":-1}})),
        ("caret.set", json!({"pos":{"story":"body","path":[0],"off":0,"block":1}})),
        ("select.line", json!({"pos":stale})),
        ("select.line", json!({"pos":foreign})),
        ("select.dragUnit", json!({"unit":"word","start":start,"end":end,"pos":stale})),
        ("select.dragUnit", json!({"unit":"word","start":foreign,"end":end,"pos":start})),
        ("select.column", json!({"anchor":start,"focus":stale})),
        ("select.column", json!({"anchor":start,"focus":foreign})),
        ("select.column", json!({"anchor":start})),
    ] {
        let point = w.point();
        let rev = s.rev();
        let batch =
            call(&mut w, &mut s, "batch", json!({"commands":[{"command":id,"params":params},{"command":"para.style","params":{"style":"Title"}}]}));
        assert_eq!(batch["data"]["isError"], true, "{id}: {batch}");
        assert_eq!(s.rev(), rev);
        assert_eq!(s.sel, human);
        assert_eq!(w.point(), point);
    }
}

#[test]
fn a_column_keeps_only_the_selected_text_from_each_row() {
    let (mut w, mut s) = start("North\nNorth\nBody");
    let user = s.sel.clone();
    let params = json!({"anchor":Pos::body(0,1),"focus":Pos::body(1,3)});
    let result = call(&mut w, &mut s, "execute", json!({"command":"select.column","params":params}));
    assert_eq!(result["data"]["isError"], false, "{result}");
    assert_eq!(send(&mut w, &mut s, "read-selection", json!({})).unwrap()["data"]["text"], "or\nor");
    assert_eq!(s.sel, user);
    assert!(s.column_segments().is_none());
    let caret = call(&mut w, &mut s, "execute", json!({"command":"caret.set","params":{"pos":Pos::body(1,1)}}));
    assert_eq!(caret["selected"], false);
    assert_eq!(s.sel, user);
}
