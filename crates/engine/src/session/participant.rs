//! Apply one author's inverse to the current document, retaining unrelated edits.
use super::{Arc, Document};
use wordcraft_doc::{Block, Paragraph};

fn field<T: Clone + PartialEq>(a: &T, b: &T, c: &mut T) -> Option<()> {
    if a != b {
        if a != c {
            return None;
        }
        c.clone_from(b);
    }
    Some(())
}
fn region<T: PartialEq>(a: &[T], b: &[T]) -> (usize, usize, usize) {
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let tail = a.iter().rev().zip(b.iter().rev()).take(a.len().min(b.len()) - start).take_while(|(x, y)| x == y).count();
    (start, a.len() - tail, b.len() - tail)
}
fn disjoint(a: (usize, usize, usize), b: (usize, usize, usize)) -> Option<(usize, usize)> {
    let ((l, r, _), (start, end, next)) = (a, b);
    if start == l {
        return None;
    }
    if r <= start {
        Some((l, r))
    } else if end <= l {
        Some((l - end + next, r - end + next))
    } else {
        None
    }
}

fn paragraph(a: &Paragraph, b: &Paragraph, c: &mut Paragraph) -> Option<()> {
    if a == b || a == c {
        return field(a, b, c);
    }
    field(&a.props, &b.props, &mut c.props)?;
    field(&a.mark, &b.mark, &mut c.mark)?;
    field(&a.section, &b.section, &mut c.section)?;
    if a.text == b.text {
        // Run lengths and object indices belong to the text they were captured with.
        if a.text != c.text && (a.runs != b.runs || a.objects != b.objects) {
            return None;
        }
        field(&a.runs, &b.runs, &mut c.runs)?;
        field(&a.objects, &b.objects, &mut c.objects)?;
        c.touch();
        return Some(());
    }
    if !a.objects.is_empty() || !b.objects.is_empty() || !c.objects.is_empty() {
        return None;
    }
    let old: Vec<_> = a.text.chars().collect();
    let wanted: Vec<_> = b.text.chars().collect();
    let current: Vec<_> = c.text.chars().collect();
    let spec = region(&old, &wanted);
    let (x, y) = if a.text == c.text { (spec.0, spec.1) } else { disjoint(spec, region(&old, &current))? };
    let offset = |s: &str, n: usize| s.char_indices().nth(n).map_or(s.len(), |(i, _)| i);
    let (start, end) = (offset(&c.text, x), offset(&c.text, y));
    let (from, to) = (offset(&b.text, spec.0), offset(&b.text, spec.2));
    // A formatting change inside the text being removed is a conflict too.
    let slice = |p: &Paragraph, i: usize, j: usize| {
        p.run_ranges()
            .filter_map(|(r, props)| {
                let len = r.end.min(j).saturating_sub(r.start.max(i));
                (len > 0).then(|| (len, props.clone()))
            })
            .collect::<Vec<_>>()
    };
    if slice(a, offset(&a.text, spec.0), offset(&a.text, spec.1)) != slice(c, start, end) {
        return None;
    }
    if start < end {
        c.delete(start, end).ok()?;
    }
    let mut at = start;
    for (r, props) in b.run_ranges() {
        let l = r.start.max(from);
        let h = r.end.min(to);
        if l < h {
            c.insert_text(at, b.text.get(l..h)?, props).ok()?;
            at += h - l;
        }
    }
    if at - start != to - from {
        return None;
    }
    c.touch();
    Some(())
}

pub(super) fn project(a: &Document, b: &Document, current: &Document) -> Option<Document> {
    if a == current {
        return Some(b.clone());
    }
    let mut c = current.clone();
    macro_rules! fields {($($f:ident),+)=>{$(field(&a.$f,&b.$f,&mut c.$f)?;)+};}
    fields!(
        last_section,
        parts,
        styles,
        numbering,
        comments,
        revisions,
        settings,
        core,
        sources,
        custom_props,
        footnote_separators,
        endnote_separators,
        media,
        passthrough,
        glossary,
        kept,
        missing_pictures,
        fit_state
    );
    if a.body == c.body {
        c.body.clone_from(&b.body);
    } else if a.body != b.body {
        if a.body.len() == b.body.len() && a.body.len() == c.body.len() {
            for ((old, new), live) in a.body.iter().zip(&b.body).zip(&mut c.body) {
                if old == new {
                    continue;
                }
                if old == live {
                    *live = new.clone();
                    continue;
                }
                match (old.as_ref(), new.as_ref(), Arc::make_mut(live)) {
                    (Block::Para(x), Block::Para(y), Block::Para(z)) => paragraph(x, y, z)?,
                    _ => return None,
                }
            }
        } else {
            let step = region(&a.body, &b.body);
            let (l, r) = disjoint(step, region(&a.body, &c.body))?;
            c.body.splice(l..r, b.body[step.0..step.2].iter().cloned());
        }
    }
    Some(c)
}
