// Project analysis: the references panel (bib entries, labels, outline, word counts, paper health), cross-file
// search and the DOI / arXiv BibTeX fetcher. Ports of `scanReferences`, `searchProject` and
// `fetchBibtexFromIdentifier` in server/index.mjs, answering with the same shapes.
use crate::{files, state::*};
use axum::{extract::State, response::Response};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

// ─────────────────────────────── text helpers ───────────────────────────────

/// `line.replace(/(?<!\\)%.*/, '')`: everything from the first `%` that is not directly after a backslash.
pub fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'%' && (i == 0 || bytes[i - 1] != b'\\') {
            return &line[..i];
        }
    }
    line
}

fn utf16_prefix(text: &str, units: usize) -> String {
    let mut count = 0;
    let mut out = String::new();
    for ch in text.chars() {
        count += ch.len_utf16();
        if count > units {
            break;
        }
        out.push(ch);
    }
    out
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

fn split_lines(content: &str) -> Vec<&str> {
    content.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect()
}

// Shared command sets (also used by the rename refactor): every `\…cite…` command, and the reference commands of
// LaTeX, hyperref and cleveref. Their argument is a comma-separated key list.
pub const CITE_COMMAND: &str = r"\\[a-zA-Z]*cite[a-zA-Z]*\*?(?:\s*\[[^\]]*\])*\s*\{";
pub const REF_COMMAND: &str = r"\\(?:ref|eqref|autoref|pageref|cref|Cref|cpageref|Cpageref|labelcref|nameref|vref|Vref|subref)\*?\s*\{";

fn rx(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid pattern"))
}

// ─────────────────────────────── bibliography ───────────────────────────────

fn bib_field(body: &str, name: &str) -> String {
    let pattern = format!(r#"(?i)\b{name}\s*=\s*(?:\{{([^{{}}]*(?:\{{[^{{}}]*\}}[^{{}}]*)*)\}}|"([^"]*)"|([0-9]+))"#);
    let Ok(re) = Regex::new(&pattern) else { return String::new() };
    let Some(c) = re.captures(body) else { return String::new() };
    let raw = c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3)).map(|m| m.as_str()).unwrap_or("");
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.replace(['{', '}'], "").trim().to_string()
}

pub fn parse_bib_entries(content: &str, file_path: &str) -> Vec<Value> {
    static HEAD: OnceLock<Regex> = OnceLock::new();
    static NEXT: OnceLock<Regex> = OnceLock::new();
    let head = rx(&HEAD, r"@([A-Za-z]+)\s*[{(]\s*([^,\s}]+)\s*,");
    let next = rx(&NEXT, r"\n\s*@[A-Za-z]+\s*[{(]");
    let mut entries = Vec::new();
    let mut pos = 0;
    while let Some(c) = head.captures_at(content, pos) {
        let whole = c.get(0).unwrap();
        let body_start = whole.end();
        let body_end = next.find_at(content, body_start).map(|m| m.start()).unwrap_or(content.len());
        pos = body_end.max(body_start);
        let kind = c[1].to_lowercase();
        if matches!(kind.as_str(), "comment" | "preamble" | "string") {
            continue;
        }
        let body = &content[body_start..body_end];
        let line = content[..whole.start()].matches('\n').count() + 1;
        let venue = ["journal", "booktitle", "publisher", "school"].iter().map(|f| bib_field(body, f)).find(|v| !v.is_empty());
        let mut entry = json!({
            "key": c[2].trim(),
            "type": kind,
            "title": bib_field(body, "title"),
            "author": bib_field(body, "author"),
            "year": bib_field(body, "year"),
            "file": file_path,
            "line": line
        });
        if let Some(venue) = venue {
            entry["venue"] = json!(venue);
        }
        entries.push(entry);
    }
    entries
}

// ─────────────────────────────── .tex summaries ───────────────────────────────

#[derive(Debug, Clone)]
pub enum OutlineEvent {
    Heading(Value),
    Include(String),
}

#[derive(Debug, Clone)]
pub struct Occurrence {
    pub key: String,
    pub file: String,
    pub line: usize,
}

impl Occurrence {
    fn as_key(&self) -> Value {
        json!({ "key": self.key, "file": self.file, "line": self.line })
    }
    fn as_target(&self) -> Value {
        json!({ "target": self.key, "file": self.file, "line": self.line })
    }
}

#[derive(Debug, Clone, Default)]
pub struct TexSummary {
    pub word_stats: Value,
    pub labels: Vec<Value>,
    pub outline: Vec<OutlineEvent>,
    pub cited_keys: HashMap<String, usize>,
    pub referenced_labels: HashMap<String, usize>,
    pub cites: Vec<Occurrence>,
    pub refs: Vec<Occurrence>,
    pub images: Vec<Occurrence>,
    pub includes: Vec<Occurrence>,
    pub todos: Vec<Value>,
    pub has_graphics_path: bool,
    pub macros: Vec<(String, String)>,
}

fn plain_word_stats(text: &str) -> Value {
    static ENVS: OnceLock<Regex> = OnceLock::new();
    static ARGS: OnceLock<Regex> = OnceLock::new();
    static CMDS: OnceLock<Regex> = OnceLock::new();
    static WORDS: OnceLock<Regex> = OnceLock::new();
    let stripped = rx(&ENVS, r"\\(?:begin|end)\{[^}]*\}").replace_all(text, " ");
    let stripped = rx(&ARGS, r"\\(?:label|ref|eqref|autoref|pageref|cite[a-zA-Z]*|includegraphics|usepackage|documentclass|bibliographystyle|bibliography|input|include)(?:\[[^\]]*\])?\{[^}]*\}").replace_all(&stripped, " ");
    let stripped = rx(&CMDS, r"\\[a-zA-Z@]+").replace_all(&stripped, " ");
    let cjk = stripped.chars().filter(|c| is_cjk(*c)).count();
    let latin: String = stripped.chars().map(|c| if is_cjk(c) { ' ' } else { c }).collect();
    let words = rx(&WORDS, r"[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*").find_iter(&latin).count();
    json!({ "cjk": cjk, "words": words, "total": cjk + words })
}

fn label_snippet(lines: &[&str], index: usize) -> String {
    let from = index.saturating_sub(2);
    let to = (index + 2).min(lines.len().saturating_sub(1));
    let mut picked: Vec<String> = Vec::new();
    for (i, line) in lines.iter().enumerate().take(to + 1).skip(from) {
        let text = strip_comment(line).trim();
        if text.is_empty() {
            continue;
        }
        if i < index && text.starts_with("\\end{") {
            continue;
        }
        if i > index && text.starts_with("\\begin{") {
            break;
        }
        picked.push(text.to_string());
        if utf16_len(&picked.join("\n")) >= 220 {
            break;
        }
    }
    utf16_prefix(&picked.join("\n"), 260)
}

const MATH_ENVS: &[&str] = &["equation", "align", "gather", "multline", "eqnarray", "flalign", "alignat", "split"];

fn enclosing_math(lines: &[&str], index: usize) -> Option<String> {
    static END_ANY: OnceLock<Regex> = OnceLock::new();
    static BEGIN: OnceLock<Regex> = OnceLock::new();
    static LABEL: OnceLock<Regex> = OnceLock::new();
    let end_any = rx(&END_ANY, r"\\end\{[A-Za-z*]+\}");
    let begin = rx(&BEGIN, r"\\begin\{([A-Za-z]+)\*?\}");
    let mut start = None;
    for i in (index.saturating_sub(15)..=index).rev() {
        let clean = strip_comment(lines[i]);
        if i < index && end_any.is_match(clean) {
            break;
        }
        if let Some(c) = begin.captures(clean) {
            if MATH_ENVS.contains(&&c[1]) {
                start = Some((i, c[1].to_string()));
                break;
            }
        }
    }
    let (start, env) = start?;
    let end_re = Regex::new(&format!(r"\\end\{{{env}\*?\}}")).ok()?;
    let end = (index..=(index + 15).min(lines.len() - 1)).find(|&i| end_re.is_match(strip_comment(lines[i])))?;
    let joined = lines[start..=end].iter().map(|l| strip_comment(l)).collect::<Vec<_>>().join("\n");
    let slice = rx(&LABEL, r"\\label\{[^}]*\}").replace_all(&joined, "").trim().to_string();
    if slice.is_empty() || utf16_len(&slice) > 1400 {
        return None;
    }
    let open = Regex::new(&format!(r"^\\begin\{{{env}\*?\}}")).ok()?;
    let close = Regex::new(&format!(r"\\end\{{{env}\*?\}}$")).ok()?;
    let inner = open.replace(&slice, "");
    let inner = close.replace(&inner, "").trim().to_string();
    if inner.is_empty() {
        return None;
    }
    Some(match env.as_str() {
        "align" | "flalign" | "alignat" => format!("\\begin{{aligned}}\n{inner}\n\\end{{aligned}}"),
        "gather" => format!("\\begin{{gathered}}\n{inner}\n\\end{{gathered}}"),
        _ => inner,
    })
}

fn balanced_arg(text: &str, start: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut i = start;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    let begin = i + 1;
    let mut depth = 0i32;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 1,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((text[begin..i].to_string(), i + 1));
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn tex_macros(text: &str) -> Vec<(String, String)> {
    static CMD: OnceLock<Regex> = OnceLock::new();
    static OP: OnceLock<Regex> = OnceLock::new();
    let mut macros: Vec<(String, String)> = Vec::new();
    let set = |macros: &mut Vec<(String, String)>, name: String, body: String| {
        if let Some(existing) = macros.iter_mut().find(|(k, _)| *k == name) {
            existing.1 = body;
        } else {
            macros.push((name, body));
        }
    };
    let mut count = 0;
    let cmd = rx(&CMD, r"\\(?:newcommand|renewcommand|providecommand)\*?\s*\{\s*(\\[A-Za-z]+)\s*\}(?:\s*\[(\d+)\](?:\s*\[[^\]]*\])?)?");
    for c in cmd.captures_iter(text) {
        if count >= 80 {
            break;
        }
        let whole = c.get(0).unwrap();
        let Some((body, _)) = balanced_arg(text, whole.end()) else { continue };
        if utf16_len(&body) > 200 {
            continue;
        }
        set(&mut macros, c[1].to_string(), body.trim().to_string());
        count += 1;
    }
    let op = rx(&OP, r"\\DeclareMathOperator(\*?)\s*\{\s*(\\[A-Za-z]+)\s*\}");
    for c in op.captures_iter(text) {
        if count >= 80 {
            break;
        }
        let whole = c.get(0).unwrap();
        let Some((body, _)) = balanced_arg(text, whole.end()) else { continue };
        if utf16_len(&body) > 120 {
            continue;
        }
        set(&mut macros, c[2].to_string(), format!("\\operatorname{}{{{}}}", &c[1], body.trim()));
        count += 1;
    }
    macros
}

/// `% TODO …`, `% FIXME …`, `% 待补充 …` (case-insensitive) after a `%` that is not an escaped percent sign.
fn todo_comment(line: &str) -> Option<String> {
    const KEYWORDS: &[&str] = &["TODO", "FIXME", "XXX", "待补充", "待修改", "待完善", "待确认"];
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] != b'%' || (i > 0 && bytes[i - 1] == b'\\') {
            continue;
        }
        let rest = line[i + 1..].trim_start();
        let upper = rest.to_uppercase();
        if KEYWORDS.iter().any(|k| upper.starts_with(k)) {
            return Some(utf16_prefix(rest.trim(), 140));
        }
    }
    None
}

pub fn parse_tex_summary(content: &str, file_path: &str) -> TexSummary {
    static HEADING: OnceLock<Regex> = OnceLock::new();
    static INCLUDE: OnceLock<Regex> = OnceLock::new();
    static GRAPHICS: OnceLock<Regex> = OnceLock::new();
    static LABEL: OnceLock<Regex> = OnceLock::new();
    static CITE: OnceLock<Regex> = OnceLock::new();
    static REF: OnceLock<Regex> = OnceLock::new();
    static GRAPHICSPATH: OnceLock<Regex> = OnceLock::new();
    let heading = rx(&HEADING, r"\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}");
    let include = rx(&INCLUDE, r"\\(?:input|include)\{([^}]+)\}");
    let graphics = rx(&GRAPHICS, r"\\includegraphics(?:\s*\[[^\]]*\])*\{([^}]+)\}");
    let label = rx(&LABEL, r"\\label\{([^}]+)\}");
    let cite = CITE.get_or_init(|| Regex::new(&format!("{CITE_COMMAND}([^}}]+)\\}}")).unwrap());
    let reference = REF.get_or_init(|| Regex::new(&format!("{REF_COMMAND}([^}}]+)\\}}")).unwrap());

    let lines = split_lines(content);
    let mut summary = TexSummary {
        has_graphics_path: rx(&GRAPHICSPATH, r"\\graphicspath\s*\{").is_match(content),
        ..Default::default()
    };
    let mut stripped: Vec<&str> = Vec::with_capacity(lines.len());
    let mut current_section = String::new();
    for (index, raw) in lines.iter().enumerate() {
        let ln = index + 1;
        if summary.todos.len() < 100 {
            if let Some(text) = todo_comment(raw) {
                summary.todos.push(json!({ "file": file_path, "line": ln, "text": text }));
            }
        }
        let clean = strip_comment(raw);
        stripped.push(clean);
        if let Some(c) = heading.captures(clean) {
            current_section = c[2].trim().to_string();
            let level = match &c[1] {
                "part" | "chapter" => 0,
                "section" => 1,
                "subsection" => 2,
                "subsubsection" => 3,
                _ => 4,
            };
            let title = if current_section.is_empty() { "(未命名章节)".to_string() } else { current_section.clone() };
            summary.outline.push(OutlineEvent::Heading(
                json!({ "file": file_path, "line": ln, "level": level, "kind": &c[1], "title": title }),
            ));
        }
        if !clean.contains('\\') {
            continue;
        }
        for c in include.captures_iter(clean) {
            let target = c[1].trim().to_string();
            summary.outline.push(OutlineEvent::Include(target.clone()));
            if !target.is_empty() && summary.includes.len() < 200 {
                summary.includes.push(Occurrence { key: target, file: file_path.into(), line: ln });
            }
        }
        for c in graphics.captures_iter(clean) {
            let target = c[1].trim().to_string();
            if !target.is_empty() && summary.images.len() < 200 {
                summary.images.push(Occurrence { key: target, file: file_path.into(), line: ln });
            }
        }
        for c in label.captures_iter(clean) {
            let key = c[1].trim();
            if key.is_empty() {
                continue;
            }
            let mut entry = json!({
                "key": key,
                "file": file_path,
                "line": ln,
                "context": current_section,
                "snippet": label_snippet(&lines, index)
            });
            if let Some(math) = enclosing_math(&lines, index) {
                entry["mathTex"] = json!(math);
            }
            summary.labels.push(entry);
        }
        for c in cite.captures_iter(clean) {
            for key in c[1].split(',').map(str::trim).filter(|k| !k.is_empty() && *k != "*") {
                *summary.cited_keys.entry(key.to_string()).or_insert(0) += 1;
                if summary.cites.len() < 500 {
                    summary.cites.push(Occurrence { key: key.into(), file: file_path.into(), line: ln });
                }
            }
        }
        for c in reference.captures_iter(clean) {
            for key in c[1].split(',').map(str::trim).filter(|k| !k.is_empty()) {
                *summary.referenced_labels.entry(key.to_string()).or_insert(0) += 1;
                if summary.refs.len() < 500 {
                    summary.refs.push(Occurrence { key: key.into(), file: file_path.into(), line: ln });
                }
            }
        }
    }
    let joined = stripped.join("\n");
    summary.word_stats = plain_word_stats(&joined);
    summary.macros = tex_macros(&joined);
    summary
}

// ─────────────────────────────── /api/references ───────────────────────────────

fn active_buffers(active: Option<&Value>) -> Vec<(String, String)> {
    let items: Vec<&Value> = match active {
        Some(Value::Array(list)) => list.iter().collect(),
        Some(single @ Value::Object(_)) => vec![single],
        _ => Vec::new(),
    };
    items
        .into_iter()
        .filter_map(|item| Some((item.get("path")?.as_str()?.to_string(), item.get("content")?.as_str()?.to_string())))
        .collect()
}

fn buffer_for<'a>(buffers: &'a [(String, String)], rel: &str) -> Option<&'a str> {
    buffers.iter().rev().find(|(p, _)| p == rel).map(|(_, c)| c.as_str())
}

struct Resolved {
    path: String,
    is_bib: bool,
    bib: Vec<Value>,
    tex: Option<Arc<TexSummary>>,
    hit: bool,
}

fn resolve_include(raw: &str, from: &str, known_tex: &[String]) -> Option<String> {
    let cleaned = normalize_reference_name(raw)?;
    if let Some(direct) = resolve_project_path(&cleaned, known_tex) {
        return Some(direct);
    }
    let dir = posix_dirname(from);
    if !dir.is_empty() && dir != "." {
        return resolve_project_path(&posix_normalize(&format!("{dir}/{cleaned}")), known_tex);
    }
    None
}

pub async fn api_references(State(state): State<Arc<AppState>>, LenientJson(input): LenientJson) -> ApiResult<Response> {
    use std::os::unix::fs::MetadataExt;
    let root = state.require_root().await?;
    let root_file = match input.get("rootFile").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(raw) => Some(relative_path_str(raw)?),
        None => None,
    };
    let buffers = active_buffers(input.get("active"));
    let (files, _) = files::get_file_index(&state, &root, false).await?;
    let lower = |p: &str| p.to_lowercase();
    let bib_files: Vec<&FileItem> = files.iter().filter(|f| lower(&f.path).ends_with(".bib")).collect();
    let (prioritized, rest): (Vec<&FileItem>, Vec<&FileItem>) = files
        .iter()
        .filter(|f| lower(&f.path).ends_with(".tex"))
        .partition(|f| Some(&f.path) == root_file.as_ref() || buffers.iter().any(|(p, _)| *p == f.path));
    let relevant: Vec<String> = bib_files.into_iter().chain(prioritized).chain(rest).take(200).map(|f| f.path.clone()).collect();

    let cached = state.ref_cache.read().await.get(&root).cloned().unwrap_or_default();
    let scan_root = root.clone();
    let scan_relevant = relevant.clone();
    let (resolved, updates, removals) = tokio::task::spawn_blocking(move || {
        let mut resolved = Vec::new();
        let mut updates: Vec<(String, CachedRefEntry)> = Vec::new();
        let mut removals: Vec<String> = Vec::new();
        for path in scan_relevant {
            let is_bib = path.to_lowercase().ends_with(".bib");
            if let Some(unsaved) = buffer_for(&buffers, &path) {
                // An unsaved buffer never pollutes the disk cache.
                resolved.push(if is_bib {
                    Resolved { bib: parse_bib_entries(unsaved, &path), tex: None, is_bib, path, hit: false }
                } else {
                    Resolved { tex: Some(Arc::new(parse_tex_summary(unsaved, &path))), bib: Vec::new(), is_bib, path, hit: false }
                });
                continue;
            }
            let full = scan_root.join(&path);
            let Ok(meta) = std::fs::symlink_metadata(&full) else {
                removals.push(path);
                continue;
            };
            if !meta.is_file() || meta.size() > 2_000_000 {
                removals.push(path);
                continue;
            }
            let fp = fingerprint(&meta);
            if let Some(hit) = cached.get(&path).filter(|e| e.fingerprint == fp && e.is_bib == is_bib) {
                resolved.push(Resolved { bib: hit.bib_entries.clone(), tex: hit.tex_summary.clone(), is_bib, path, hit: true });
                continue;
            }
            let content = match std::fs::canonicalize(&full) {
                Ok(real) if inside(&scan_root, &real) => std::fs::read_to_string(real).ok(),
                _ => None,
            };
            let Some(content) = content else {
                removals.push(path);
                continue;
            };
            let entry = CachedRefEntry {
                fingerprint: fp,
                is_bib,
                bib_entries: if is_bib { parse_bib_entries(&content, &path) } else { Vec::new() },
                tex_summary: if is_bib { None } else { Some(Arc::new(parse_tex_summary(&content, &path))) },
            };
            resolved.push(Resolved { bib: entry.bib_entries.clone(), tex: entry.tex_summary.clone(), is_bib, path: path.clone(), hit: false });
            updates.push((path, entry));
        }
        (resolved, updates, removals)
    })
    .await
    .map_err(|_| ApiError::internal("引用分析失败"))?;

    {
        let mut all = state.ref_cache.write().await;
        if !all.contains_key(&root) && all.len() >= 4 {
            if let Some(oldest) = all.keys().next().cloned() {
                all.remove(&oldest);
            }
        }
        let project = all.entry(root.clone()).or_default();
        for path in removals {
            project.remove(&path);
        }
        for (path, entry) in updates {
            project.insert(path, entry);
        }
        if project.len() > 600 {
            let keep: HashSet<&String> = relevant.iter().collect();
            project.retain(|path, _| keep.contains(path));
        }
    }

    let cache_hits = resolved.iter().filter(|r| r.hit).count();
    let mut raw_bib: Vec<Value> = Vec::new();
    let mut raw_labels: Vec<Value> = Vec::new();
    let mut word_counts = Map::new();
    let mut summaries: Vec<(String, Arc<TexSummary>)> = Vec::new();
    let mut cite_totals: HashMap<String, usize> = HashMap::new();
    let mut ref_totals: HashMap<String, usize> = HashMap::new();
    for item in resolved {
        if item.is_bib {
            raw_bib.extend(item.bib);
        } else if let Some(summary) = item.tex {
            word_counts.insert(item.path.clone(), summary.word_stats.clone());
            raw_labels.extend(summary.labels.iter().cloned());
            for (k, c) in &summary.cited_keys {
                *cite_totals.entry(k.clone()).or_insert(0) += c;
            }
            for (k, c) in &summary.referenced_labels {
                *ref_totals.entry(k.clone()).or_insert(0) += c;
            }
            summaries.push((item.path, summary));
        }
    }
    let key_of = |v: &Value| v.get("key").and_then(Value::as_str).unwrap_or("").to_string();
    let mut label_defs: HashMap<String, usize> = HashMap::new();
    for label in &raw_labels {
        *label_defs.entry(key_of(label)).or_insert(0) += 1;
    }
    let bib: Vec<Value> = raw_bib
        .into_iter()
        .map(|mut b| {
            b["citeCount"] = json!(cite_totals.get(&key_of(&b)).copied().unwrap_or(0));
            b
        })
        .collect();
    let labels: Vec<Value> = raw_labels
        .into_iter()
        .map(|mut l| {
            let key = key_of(&l);
            l["refCount"] = json!(ref_totals.get(&key).copied().unwrap_or(0));
            l["duplicate"] = json!(label_defs.get(&key).copied().unwrap_or(0) > 1);
            l
        })
        .collect();
    let uncited = bib.iter().filter(|b| b["citeCount"] == json!(0)).count();
    let duplicate_labels = labels.iter().filter(|l| l["duplicate"] == json!(true)).count();

    // The outline follows the document: the root file first, descending into \input / \include where they occur.
    let known_tex: Vec<String> = summaries.iter().map(|(p, _)| p.clone()).collect();
    let by_path: HashMap<&str, &Arc<TexSummary>> = summaries.iter().map(|(p, s)| (p.as_str(), s)).collect();
    let mut outline: Vec<Value> = Vec::new();
    let mut visited: HashSet<String> = HashSet::new();
    fn walk(
        file: &str,
        depth: usize,
        by_path: &HashMap<&str, &Arc<TexSummary>>,
        known: &[String],
        visited: &mut HashSet<String>,
        outline: &mut Vec<Value>,
    ) {
        if depth > 6 || visited.contains(file) {
            return;
        }
        let Some(summary) = by_path.get(file) else { return };
        visited.insert(file.to_string());
        for event in &summary.outline {
            match event {
                OutlineEvent::Heading(h) => outline.push(h.clone()),
                OutlineEvent::Include(target) => {
                    if let Some(child) = resolve_include(target, file, known) {
                        walk(&child, depth + 1, by_path, known, visited, outline);
                    }
                }
            }
        }
    }
    if let Some(root_rel) = root_file.as_deref() {
        walk(root_rel, 0, &by_path, &known_tex, &mut visited, &mut outline);
    }
    for path in &known_tex {
        walk(path, 0, &by_path, &known_tex, &mut visited, &mut outline);
    }

    let defined_bib: HashSet<String> = bib.iter().map(key_of).collect();
    let defined_labels: HashSet<String> = labels.iter().map(key_of).collect();
    let image_files: Vec<&str> = files.iter().filter(|f| f.kind == "image").map(|f| f.path.as_str()).collect();
    let image_set: HashSet<&str> = image_files.iter().copied().collect();
    let mut image_bases: HashSet<String> = HashSet::new();
    for path in &image_files {
        let base = path.rsplit('/').next().unwrap_or(path);
        image_bases.insert(base.to_string());
        image_bases.insert(match base.rfind('.') {
            Some(i) => base[..i].to_string(),
            None => base.to_string(),
        });
    }
    let any_graphics_path = summaries.iter().any(|(_, s)| s.has_graphics_path);
    let image_exists = |raw: &str, from: &str| -> bool {
        if raw.is_empty() || raw.contains('\\') {
            return true;
        }
        let norm = raw.trim().replace('\\', "/");
        let norm = norm.strip_prefix("./").unwrap_or(&norm).to_string();
        if norm.is_empty() {
            return true;
        }
        let dir = posix_dirname(from);
        for ext in ["", ".png", ".jpg", ".jpeg", ".pdf", ".svg", ".eps"] {
            let candidate = format!("{norm}{ext}");
            if image_set.contains(candidate.as_str()) {
                return true;
            }
            if dir != "." && image_set.contains(posix_normalize(&format!("{dir}/{candidate}")).as_str()) {
                return true;
            }
        }
        if any_graphics_path || !norm.contains('/') {
            let base = norm.rsplit('/').next().unwrap_or(&norm);
            let stem = match base.rfind('.') {
                Some(i) => &base[..i],
                None => base,
            };
            if image_bases.contains(base) || image_bases.contains(stem) {
                return true;
            }
        }
        false
    };
    static AUX: OnceLock<Regex> = OnceLock::new();
    let aux = AUX.get_or_init(|| RegexBuilder::new(r"\.(aux|bbl|toc|lof|lot)$").case_insensitive(true).build().unwrap());
    let (mut undefined_cites, mut undefined_refs, mut missing_images, mut missing_inputs, mut todos) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (path, summary) in &summaries {
        for occ in &summary.cites {
            if undefined_cites.len() >= 100 {
                break;
            }
            if !occ.key.contains('\\') && !defined_bib.contains(&occ.key) {
                undefined_cites.push(occ.as_key());
            }
        }
        for occ in &summary.refs {
            if undefined_refs.len() >= 100 {
                break;
            }
            if !occ.key.contains('\\') && !defined_labels.contains(&occ.key) {
                undefined_refs.push(occ.as_key());
            }
        }
        for occ in &summary.images {
            if missing_images.len() >= 100 {
                break;
            }
            if !image_exists(&occ.key, path) {
                missing_images.push(occ.as_target());
            }
        }
        for occ in &summary.includes {
            if missing_inputs.len() >= 100 {
                break;
            }
            if occ.key.contains('\\') || aux.is_match(&occ.key) {
                continue;
            }
            if resolve_include(&occ.key, path, &known_tex).is_none() {
                missing_inputs.push(occ.as_target());
            }
        }
        for todo in &summary.todos {
            if todos.len() >= 100 {
                break;
            }
            todos.push(todo.clone());
        }
    }
    let has_bib = !bib.is_empty() || relevant.iter().any(|p| p.to_lowercase().ends_with(".bib"));
    let issue_count = if has_bib { undefined_cites.len() } else { 0 }
        + undefined_refs.len()
        + missing_images.len()
        + missing_inputs.len()
        + duplicate_labels;
    let mut macros = Map::new();
    for (_, summary) in &summaries {
        for (k, v) in &summary.macros {
            if macros.len() >= 120 {
                break;
            }
            macros.insert(k.clone(), json!(v));
        }
    }
    Ok(reply(
        200,
        json!({
            "bib": bib,
            "labels": labels,
            "wordCounts": word_counts,
            "projectOutline": outline,
            "filesScanned": relevant.len(),
            "uncitedCount": uncited,
            "duplicateLabelCount": duplicate_labels,
            "cacheHits": cache_hits,
            "health": {
                "hasBib": has_bib,
                "undefinedCites": undefined_cites,
                "undefinedRefs": undefined_refs,
                "missingImages": missing_images,
                "missingInputs": missing_inputs,
                "todos": todos,
                "issueCount": issue_count
            },
            "macros": macros
        }),
    ))
}

// ─────────────────────────────── /api/search ───────────────────────────────

const PER_FILE_MATCH_LIMIT: usize = 50;
const SEARCH_BUDGET: Duration = Duration::from_millis(1500);

/// Nested and adjacent quantifiers — `(a+)+`, `(a*)*`, `a**`, `(a+){2,}`. Rust's engine is linear-time and would
/// cope, but the replacement preview runs the same pattern through JavaScript in the editor, where it would hang
/// the window, so such patterns are refused here exactly like the Node server does.
fn risky_pattern(query: &str) -> bool {
    static RISKY: OnceLock<Regex> = OnceLock::new();
    rx(&RISKY, r"(\((?:[^()\\]|\\.)*[+*]\)[+*]|\((?:[^()\\]|\\.)*[+*]\)\{\d+,\d*\}|[+*][+*]|\(\?[!:][^)]*[+*]\)[+*])").is_match(query)
}

/// JavaScript's `\d`, `\w` and `\b` are ASCII-only while Rust's are Unicode-aware (`\w` would match 汉字). The
/// editor replaces with JavaScript, so the search translates those classes to keep both sides on one meaning.
fn javascript_classes(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 16);
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        if c == '\\' {
            let Some(next) = chars.next() else {
                out.push(c);
                break;
            };
            let replacement = match (in_class, next) {
                (false, 'd') => Some("[0-9]"),
                (false, 'D') => Some("[^0-9]"),
                (false, 'w') => Some("[0-9A-Za-z_]"),
                (false, 'W') => Some("[^0-9A-Za-z_]"),
                (false, 'b') => Some("(?-u:\\b)"),
                (false, 'B') => Some("(?-u:\\B)"),
                (true, 'd') => Some("0-9"),
                (true, 'w') => Some("0-9A-Za-z_"),
                _ => None,
            };
            match replacement {
                Some(r) => out.push_str(r),
                None => {
                    out.push('\\');
                    out.push(next);
                }
            }
            continue;
        }
        if c == '[' && !in_class {
            in_class = true;
            out.push(c);
            if chars.peek() == Some(&'^') {
                out.push(chars.next().unwrap());
            }
            if chars.peek() == Some(&']') {
                out.push(chars.next().unwrap());
            }
            continue;
        }
        if c == ']' && in_class {
            in_class = false;
        }
        out.push(c);
    }
    out
}

fn clamp_limit(value: Option<f64>, fallback: usize, ceiling: usize) -> usize {
    let wanted = value.filter(|v| *v > 0.0).map(|v| v.floor() as usize).unwrap_or(fallback);
    wanted.min(ceiling)
}

pub async fn api_search(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let query = input.get("query").and_then(Value::as_str).unwrap_or("").to_string();
    if query.is_empty() {
        return Err(ApiError::bad_request("请输入搜索关键词"));
    }
    let case_sensitive = bool_field(&input, "caseSensitive");
    let regex_mode = bool_field(&input, "regex");
    let all_files = bool_field(&input, "allFiles");
    if regex_mode && risky_pattern(&query) {
        return Err(ApiError::bad_request("正则存在灾难性回溯风险，请简化（如 (a+)+ 改成 a+）"));
    }
    let pattern = if regex_mode { javascript_classes(&query) } else { regex::escape(&query) };
    let matcher = RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(4_000_000)
        .build()
        .map_err(|_| ApiError::bad_request("正则表达式无效"))?;
    let max_files = clamp_limit(num_field(&input, "maxFiles"), 200, if all_files { 2000 } else { 400 });
    let max_matches = clamp_limit(num_field(&input, "maxMatches"), 300, 1000);
    let buffers = active_buffers(input.get("active"));
    let (files, _) = files::get_file_index(&state, &root, false).await?;
    let text_files: Vec<String> = files.into_iter().filter(|f| f.kind == "text").map(|f| f.path).collect();
    let scan: Vec<String> = text_files.iter().take(max_files).cloned().collect();
    let mut truncated = text_files.len() > scan.len();

    let (matches, more, timed_out) = tokio::task::spawn_blocking(move || {
        let started = Instant::now();
        let mut matches: Vec<Value> = Vec::new();
        let mut truncated = false;
        let mut timed_out = false;
        'files: for (index, path) in scan.iter().enumerate() {
            if index > 0 && started.elapsed() > SEARCH_BUDGET {
                timed_out = true;
                truncated = true;
                break;
            }
            let content = match buffer_for(&buffers, path) {
                Some(unsaved) => unsaved.to_string(),
                None => {
                    let full = root.join(path);
                    let Ok(meta) = std::fs::metadata(&full) else { continue };
                    if meta.len() > 2_000_000 {
                        continue;
                    }
                    let Ok(real) = std::fs::canonicalize(&full) else { continue };
                    if !inside(&root, &real) {
                        continue;
                    }
                    let Ok(text) = std::fs::read_to_string(real) else { continue };
                    text
                }
            };
            let mut in_file = 0;
            for (i, line) in split_lines(&content).into_iter().enumerate() {
                if utf16_len(line) > 20_000 {
                    continue;
                }
                let Some(hit) = matcher.find(line) else { continue };
                // Offsets are UTF-16 code units relative to the trimmed text: what JavaScript's `slice` expects.
                let trimmed_start = line.trim_start();
                let leading = utf16_len(&line[..line.len() - trimmed_start.len()]);
                let start = utf16_len(&line[..hit.start()]).saturating_sub(leading);
                let length = utf16_len(hit.as_str()).max(1);
                matches.push(json!({
                    "file": path,
                    "line": i + 1,
                    "text": utf16_prefix(line.trim(), 240),
                    "start": start,
                    "length": length
                }));
                in_file += 1;
                if matches.len() >= max_matches {
                    truncated = true;
                    break 'files;
                }
                // One file must not eat the whole answer: 50 hits per file, then the next one.
                if in_file >= PER_FILE_MATCH_LIMIT {
                    truncated = true;
                    break;
                }
            }
        }
        (matches, truncated, timed_out)
    })
    .await
    .map_err(|_| ApiError::internal("搜索失败"))?;
    truncated = truncated || more;
    let files_searched = (max_files).min(text_files.len());
    Ok(reply(
        200,
        json!({
            "query": query,
            "matches": matches,
            "truncated": truncated,
            "timedOut": timed_out,
            "filesSearched": files_searched
        }),
    ))
}

// ─────────────────────────────── /api/bib/fetch ───────────────────────────────

fn xml_text(xml: &str, tag: &str) -> String {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    let Ok(re) = RegexBuilder::new(&format!(r"<{tag}(?:\s[^>]*)?>((?s:.*?))</{tag}>")).case_insensitive(true).build() else {
        return String::new();
    };
    re.captures(xml)
        .map(|c| rx(&TAGS, r"<[^>]+>").replace_all(&c[1], "").split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default()
}

const BAD_IDENTIFIER: &str = "请输入有效的 DOI（如 10.1145/...）或 arXiv 编号/链接（如 1706.03762）";

/// Only doi.org and export.arxiv.org are ever contacted, and only with an identifier extracted by a strict
/// pattern: the text from the page can never choose a host (no SSRF).
pub async fn api_bib_fetch(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let raw = str_field(&input, "query").or_else(|| str_field(&input, "identifier")).unwrap_or("").trim().to_string();
    if raw.is_empty() {
        return Err(ApiError::bad_request(BAD_IDENTIFIER));
    }
    if utf16_len(&raw) > 300 {
        return Err(ApiError::bad_request("DOI 或 arXiv 编号过长"));
    }
    static DOI: OnceLock<Regex> = OnceLock::new();
    static DOI_TAIL: OnceLock<Regex> = OnceLock::new();
    static ARXIV: OnceLock<Regex> = OnceLock::new();
    static ARXIV_BARE: OnceLock<Regex> = OnceLock::new();
    let doi_re = DOI.get_or_init(|| {
        RegexBuilder::new(r"(?:https?://(?:dx\.)?doi\.org/|doi:\s*)?(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)").case_insensitive(true).build().unwrap()
    });
    if let Some(c) = doi_re.captures(&raw) {
        let doi = rx(&DOI_TAIL, r"[.,;)]+$").replace(&c[1], "").to_string();
        let url = format!("https://doi.org/{}", urlencoding::encode(&doi));
        let response = state
            .http_client
            .get(&url)
            .header("Accept", "application/x-bibtex; charset=utf-8")
            .send()
            .await
            .map_err(|_| ApiError::new(502, "无法连接 doi.org（请检查本机网络或手动粘贴 BibTeX）"))?;
        if !response.status().is_success() {
            return Err(if response.status().as_u16() == 404 {
                ApiError::not_found(format!("未找到 DOI：{doi}"))
            } else {
                ApiError::new(502, "doi.org 暂时无法响应")
            });
        }
        let bibtex = response.text().await.unwrap_or_default().trim().to_string();
        if !bibtex.starts_with('@') {
            return Err(ApiError::new(502, "未能从 DOI 解析出标准 BibTeX"));
        }
        return Ok(reply(200, json!({ "ok": true, "source": "doi", "identifier": doi, "bibtex": bibtex })));
    }
    let arxiv_re = ARXIV.get_or_init(|| {
        RegexBuilder::new(r"(?:https?://arxiv\.org/(?:abs|pdf)/|arxiv:\s*)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)?)")
            .case_insensitive(true)
            .build()
            .unwrap()
    });
    let bare = ARXIV_BARE.get_or_init(|| Regex::new(r"^(\d{4}\.\d{4,5}(?:v\d+)?)$").unwrap());
    let Some(id) = arxiv_re.captures(&raw).or_else(|| bare.captures(&raw)).map(|c| c[1].to_string()) else {
        return Err(ApiError::bad_request(BAD_IDENTIFIER));
    };
    let id = id.strip_suffix(".pdf").unwrap_or(&id).to_string();
    let url = format!("https://export.arxiv.org/api/query?id_list={}", urlencoding::encode(&id));
    let response = state
        .http_client
        .get(&url)
        .send()
        .await
        .map_err(|_| ApiError::new(502, "无法连接 arXiv 接口（请检查本机网络或手动粘贴 BibTeX）"))?;
    if !response.status().is_success() {
        return Err(ApiError::new(502, "arXiv 接口暂时无法响应"));
    }
    let xml = response.text().await.unwrap_or_default();
    static ENTRY: OnceLock<Regex> = OnceLock::new();
    static AUTHOR: OnceLock<Regex> = OnceLock::new();
    static CATEGORY: OnceLock<Regex> = OnceLock::new();
    let entry_re = ENTRY.get_or_init(|| RegexBuilder::new(r"<entry>((?s:.*?))</entry>").case_insensitive(true).build().unwrap());
    let Some(entry) = entry_re.captures(&xml).map(|c| c[1].to_string()) else {
        return Err(ApiError::not_found(format!("未找到 arXiv 论文：{id}")));
    };
    let title = xml_text(&entry, "title");
    if title.is_empty() || title.eq_ignore_ascii_case("error") {
        return Err(ApiError::not_found(format!("未找到 arXiv 论文：{id}")));
    }
    let author_re = AUTHOR.get_or_init(|| {
        RegexBuilder::new(r"<author>\s*<name>((?s:.*?))</name>\s*</author>").case_insensitive(true).build().unwrap()
    });
    let authors: Vec<String> = author_re
        .captures_iter(&entry)
        .map(|c| c[1].split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|a| !a.is_empty())
        .collect();
    let published = xml_text(&entry, "published");
    let year = published
        .get(..4)
        .filter(|y| y.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_string)
        .unwrap_or_else(|| {
            let days = now_ms() / 86_400_000;
            (1970 + days * 400 / 146_097).to_string()
        });
    let category = CATEGORY
        .get_or_init(|| RegexBuilder::new(r#"primary_category[^>]*term="([^"]+)""#).case_insensitive(true).build().unwrap())
        .captures(&entry)
        .map(|c| c[1].to_string())
        .unwrap_or_default();
    let alnum = |s: &str| s.to_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect::<String>();
    let surname = authors.first().and_then(|a| a.split_whitespace().last()).map(alnum).filter(|s| !s.is_empty()).unwrap_or_else(|| "arxiv".into());
    let first_word = title
        .split_whitespace()
        .find(|w| w.chars().filter(|c| c.is_ascii_alphabetic()).count() >= 4)
        .map(alnum)
        .unwrap_or_else(|| "paper".into());
    let clean_id = Regex::new(r"(?i)v\d+$").unwrap().replace(&id, "").to_string();
    let mut lines = vec![format!("@article{{{surname}{year}{first_word},"), format!("  title   = {{{title}}},")];
    if !authors.is_empty() {
        lines.push(format!("  author  = {{{}}},", authors.join(" and ")));
    }
    lines.push(format!("  journal = {{arXiv preprint arXiv:{clean_id}}},"));
    lines.push(format!("  year    = {{{year}}},"));
    lines.push(format!("  eprint  = {{{clean_id}}},"));
    lines.push("  archivePrefix = {arXiv},".into());
    if !category.is_empty() {
        lines.push(format!("  primaryClass  = {{{category}}},"));
    }
    lines.push(format!("  url     = {{https://arxiv.org/abs/{clean_id}}}"));
    lines.push("}".into());
    Ok(reply(200, json!({ "ok": true, "source": "arxiv", "identifier": clean_id, "bibtex": lines.join("\n") })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn javascript_class_semantics() {
        let re = Regex::new(&javascript_classes(r"\w+")).unwrap();
        assert_eq!(re.find("数据abc").map(|m| m.as_str()), Some("abc"));
        let re = Regex::new(&javascript_classes(r"[\d.]+")).unwrap();
        assert_eq!(re.find("x 3.14").map(|m| m.as_str()), Some("3.14"));
        let re = Regex::new(&javascript_classes(r"\bfoo\b")).unwrap();
        assert!(re.is_match("数据 foo 数据"));
        assert!(risky_pattern("(a+)+"));
        assert!(!risky_pattern("a+b"));
    }

    #[test]
    fn bib_entries_and_bare_years() {
        let bib = "@article{a,\n title={T {X}},\n year = 2017\n}\n@string{x = \"y\"}\n@book{b, title=\"Q\"}";
        let entries = parse_bib_entries(bib, "r.bib");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["title"], "T X");
        assert_eq!(entries[0]["year"], "2017");
        assert_eq!(entries[1]["key"], "b");
        assert_eq!(entries[1]["line"], 6);
    }

    #[test]
    fn cleveref_lists_are_split() {
        let s = parse_tex_summary("见\\cref{fig:a,fig:b}与\\parencite[p.~3]{k1, k2}\n", "m.tex");
        assert_eq!(s.refs.iter().map(|o| o.key.as_str()).collect::<Vec<_>>(), ["fig:a", "fig:b"]);
        assert_eq!(s.cites.iter().map(|o| o.key.as_str()).collect::<Vec<_>>(), ["k1", "k2"]);
    }
}
