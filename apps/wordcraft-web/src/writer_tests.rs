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
