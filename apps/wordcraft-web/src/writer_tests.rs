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
