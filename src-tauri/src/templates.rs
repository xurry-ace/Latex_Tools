// Starter templates, shared with the Node server: both read server/templates/ (Node at startup, Rust at build
// time), so the two servers always hand out the same starter projects.

pub fn files(kind: &str) -> Option<Vec<(&'static str, &'static str)>> {
    match kind {
        "chinese" => Some(vec![
            ("main.tex", include_str!("../../server/templates/chinese/main.tex")),
            ("references.bib", include_str!("../../server/templates/chinese/references.bib")),
        ]),
        "english" => Some(vec![
            ("main.tex", include_str!("../../server/templates/english/main.tex")),
            ("references.bib", include_str!("../../server/templates/english/references.bib")),
        ]),
        "tutorial" => Some(vec![
            ("main.tex", include_str!("../../server/templates/tutorial/main.tex")),
            ("references.bib", include_str!("../../server/templates/tutorial/references.bib")),
        ]),
        "thesis" => Some(vec![
            ("main.tex", include_str!("../../server/templates/thesis/main.tex")),
            ("sections/intro.tex", include_str!("../../server/templates/thesis/sections/intro.tex")),
            ("sections/method.tex", include_str!("../../server/templates/thesis/sections/method.tex")),
            ("sections/experiments.tex", include_str!("../../server/templates/thesis/sections/experiments.tex")),
            ("sections/conclusion.tex", include_str!("../../server/templates/thesis/sections/conclusion.tex")),
            ("references.bib", include_str!("../../server/templates/thesis/references.bib")),
        ]),
        "beamer" => Some(vec![
            ("main.tex", include_str!("../../server/templates/beamer/main.tex")),
        ]),
        _ => None,
    }
}
