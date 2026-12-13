use crate::{files::get_file_index, state::*};
use axum::{extract::State, Json};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, OnceLock,
    },
    time::UNIX_EPOCH,
};

#[derive(Debug, Clone)]
pub struct TexSummary {
    pub word_stats: Value,
    pub outline: Vec<Value>,
    pub labels: Vec<Value>,
    pub cited_keys: HashMap<String, usize>,
    pub referenced_labels: HashMap<String, usize>,
    pub cite_sites: Vec<(String, usize)>,
    pub ref_sites: Vec<(String, usize)>,
    pub image_sites: Vec<(String, usize)>,
    pub input_sites: Vec<(String, usize)>,
    pub todos: Vec<Value>,
    pub macros: HashMap<String, String>,
}

// Compiled ONCE for the entire process lifetime — zero regex compilation overhead per request.
fn re_bib_head() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)@([a-z]+)\s*\{\s*([^,\s\}]+)\s*,").unwrap())
}
fn re_bib_field() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(title|author|year|journal|booktitle|publisher)\s*=\s*(?:\{((?:[^{}]|\{[^{}]*\})*)\}|"([^"]*)"|(\d{4}))"#).unwrap()
    })
}
fn re_sec() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\{([^}]*)\}")
            .unwrap()
    })
}
fn re_label() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\label\{([^}]+)\}").unwrap())
}
fn re_cite() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"\\(?:cite[a-z]*|parencite|textcite|autocite|footcite)\*?(?:\[[^\]]*\])*\{([^}]+)\}",
        )
        .unwrap()
    })
}
fn re_ref() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\(?:eq|page|auto|c|C)?ref\{([^}]+)\}").unwrap())
}
fn re_img() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}").unwrap())
}
fn re_inp() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\(?:input|include)\{([^}]+)\}").unwrap())
}
fn re_macro() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\\(?:re)?newcommand\*?\{\\([a-zA-Z@]+)\}\{([^{}]+)\}").unwrap())
}
fn re_doi() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)?(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)$")
            .unwrap()
    })
}
fn re_arxiv() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:https?://arxiv\.org/(?:abs|pdf)/|arxiv:\s*)(\d{4}\.\d{4,5}(?:v\d+)?)$")
            .unwrap()
    })
}

fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'%' {
            return &line[..i];
        }
        i += 1;
    }
    line
}

pub fn parse_bib_entries(content: &str, file_path: &str) -> Vec<Value> {
    let re_head = re_bib_head();
    let re_field = re_bib_field();
    let mut out = Vec::new();
    let matches: Vec<_> = re_head.captures_iter(content).collect();
    for (idx, cap) in matches.iter().enumerate() {
        let start = cap.get(0).unwrap().start();
        let end = matches
            .get(idx + 1)
            .map(|c| c.get(0).unwrap().start())
            .unwrap_or(content.len());
        let block = &content[start..end];
        let line = content[..start].as_bytes().iter().filter(|&&b| b == b'\n').count() + 1;
        let kind = cap[1].to_lowercase();
        let key = cap[2].trim().to_string();
        if kind == "string" || kind == "comment" || kind == "preamble" {
            continue;
        }
        let mut title = String::new();
        let mut author = String::new();
        let mut year = String::new();
        let mut venue = String::new();
        for fcap in re_field.captures_iter(block) {
            let fname = fcap[1].to_lowercase();
            let val = fcap
                .get(2)
                .or_else(|| fcap.get(3))
                .or_else(|| fcap.get(4))
                .map(|m| m.as_str().replace(['\n', '\r'], " ").trim().to_string())
                .unwrap_or_default();
            match fname.as_str() {
                "title" => title = val,
                "author" => author = val,
                "year" => year = val,
                "journal" | "booktitle" | "publisher" if venue.is_empty() => venue = val,
                _ => {}
            }
        }
        out.push(json!({
            "key": key,
            "type": kind,
            "title": title,
            "author": author,
            "year": year,
            "venue": venue,
            "file": file_path,
            "line": line
        }));
    }
    out
}

fn extract_math_context(lines: &[&str], idx: usize) -> String {
    let start = idx.saturating_sub(8);
    let end = (idx + 8).min(lines.len().saturating_sub(1));
    let mut begin_idx = None;
    for i in (start..=idx).rev() {
        let t = strip_comment(lines[i]);
        if t.contains(r"\begin{equation")
            || t.contains(r"\begin{align")
            || t.contains(r"\begin{gather")
            || t.contains(r"\[")
        {
            begin_idx = Some(i);
            break;
        }
        if i < idx && (t.contains(r"\end{") || t.contains(r"\]")) {
            break;
        }
    }
    let Some(b) = begin_idx else {
        return String::new();
    };
    let mut end_idx = None;
    for i in idx..=end {
        let t = strip_comment(lines[i]);
        if t.contains(r"\end{equation")
            || t.contains(r"\end{align")
            || t.contains(r"\end{gather")
            || t.contains(r"\]")
        {
            end_idx = Some(i);
            break;
        }
    }
    let Some(e) = end_idx else {
        return String::new();
    };
    lines[b..=e].join("\n").chars().take(1200).collect()
}

pub fn parse_tex_summary(content: &str, file_path: &str) -> TexSummary {
    let re_sec = re_sec();
    let re_label = re_label();
    let re_cite = re_cite();
    let re_ref = re_ref();
    let re_img = re_img();
    let re_inp = re_inp();
    let re_macro = re_macro();

    let mut outline = Vec::new();
    let mut labels = Vec::new();
    let mut cited_keys: HashMap<String, usize> = HashMap::new();
    let mut referenced_labels: HashMap<String, usize> = HashMap::new();
    let mut cite_sites = Vec::new();
    let mut ref_sites = Vec::new();
    let mut image_sites = Vec::new();
    let mut input_sites = Vec::new();
    let mut todos = Vec::new();
    let mut macros = HashMap::new();

    let mut cjk = 0usize;
    let mut latin = 0usize;
    let lines: Vec<&str> = content.lines().collect();

    for (idx, raw) in lines.iter().enumerate() {
        let ln = idx + 1;
        if let Some(pos) = raw.find('%') {
            let comment = &raw[pos + 1..];
            if comment.contains("TODO") || comment.contains("FIXME") || comment.contains("待补充") {
                todos.push(json!({ "file": file_path, "line": ln, "text": comment.trim() }));
            }
        }
        let code = strip_comment(raw);
        let mut in_latin_word = false;
        for ch in code.chars() {
            if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
                cjk += 1;
                in_latin_word = false;
            } else if ch.is_ascii_alphanumeric() {
                if !in_latin_word {
                    latin += 1;
                    in_latin_word = true;
                }
            } else {
                in_latin_word = false;
            }
        }

        // Fast-path byte check: skip all 7 regex engines on plain prose lines with no backslash!
        if !code.as_bytes().contains(&b'\\') {
            continue;
        }

        if code.contains("section")
            || code.contains("chapter")
            || code.contains("part")
            || code.contains("paragraph")
        {
            for cap in re_sec.captures_iter(code) {
                let level = match &cap[1] {
                    "part" | "chapter" => 0,
                    "section" => 1,
                    "subsection" => 2,
                    "subsubsection" => 3,
                    _ => 4,
                };
                outline.push(json!({
                    "title": cap[2].trim(),
                    "level": level,
                    "file": file_path,
                    "line": ln
                }));
            }
        }
        if code.contains(r"\label") {
            for cap in re_label.captures_iter(code) {
                let key = cap[1].trim().to_string();
                let snippet = raw.trim().chars().take(120).collect::<String>();
                let math_tex = extract_math_context(&lines, idx);
                labels.push(json!({
                    "key": key,
                    "file": file_path,
                    "line": ln,
                    "snippet": snippet,
                    "mathTex": math_tex
                }));
            }
        }
        if code.contains("cite") {
            for cap in re_cite.captures_iter(code) {
                for k in cap[1].split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    *cited_keys.entry(k.to_string()).or_insert(0) += 1;
                    cite_sites.push((k.to_string(), ln));
                }
            }
        }
        if code.contains("ref{") {
            for cap in re_ref.captures_iter(code) {
                let k = cap[1].trim().to_string();
                if !k.is_empty() {
                    *referenced_labels.entry(k.clone()).or_insert(0) += 1;
                    ref_sites.push((k, ln));
                }
            }
        }
        if code.contains(r"\includegraphics") {
            for cap in re_img.captures_iter(code) {
                image_sites.push((cap[1].trim().to_string(), ln));
            }
        }
        if code.contains(r"\input") || code.contains(r"\include{") {
            for cap in re_inp.captures_iter(code) {
                input_sites.push((cap[1].trim().to_string(), ln));
            }
        }
        if code.contains("newcommand") {
            for cap in re_macro.captures_iter(code) {
                macros.insert(format!("\\{}", &cap[1]), cap[2].to_string());
            }
        }
    }

    TexSummary {
        word_stats: json!({ "cjk": cjk, "latin": latin, "total": cjk + latin }),
        outline,
        labels,
        cited_keys,
        referenced_labels,
        cite_sites,
        ref_sites,
        image_sites,
        input_sites,
        todos,
        macros,
    }
}

#[derive(Deserialize, Default)]
pub struct RefReq {
    pub active: Option<Value>,
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
}

fn extract_active_buffers(active: Option<&Value>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(v) = active else { return map };
    if let Some(arr) = v.as_array() {
        for item in arr {
            if let (Some(p), Some(c)) = (
                item.get("path").and_then(|x| x.as_str()),
                item.get("content").and_then(|x| x.as_str()),
            ) {
                if let Ok(rel) = normalize_rel_path(p) {
                    map.insert(rel, c.to_string());
                }
            }
        }
    } else if let (Some(p), Some(c)) = (
        v.get("path").and_then(|x| x.as_str()),
        v.get("content").and_then(|x| x.as_str()),
    ) {
        if let Ok(rel) = normalize_rel_path(p) {
            map.insert(rel, c.to_string());
        }
    }
    map
}

fn stat_fingerprint(meta: &fs::Metadata) -> String {
    let (secs, nanos) = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs(), d.subsec_nanos()))
        .unwrap_or((0, 0));
    format!("{secs}:{nanos}:{}", meta.len())
}

pub async fn api_references(
    State(state): State<Arc<AppState>>,
    body: Option<Json<RefReq>>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let req = body.map(|b| b.0).unwrap_or_default();
    let root_file_hint = req.root_file.as_deref().unwrap_or("");
    let buffers = extract_active_buffers(req.active.as_ref());
    let (files, _) = get_file_index(&state, false).await?;
    let all_paths: HashSet<String> = files.iter().map(|f| f.path.clone()).collect();

    // Prioritize rootFile and active buffers within the 200-file cap
    let mut prioritized = Vec::new();
    let mut rest = Vec::new();
    for f in files {
        if !(f.path.ends_with(".tex") || f.path.ends_with(".bib")) {
            continue;
        }
        if f.path.ends_with(".bib") || f.path == root_file_hint || buffers.contains_key(&f.path) {
            prioritized.push(f);
        } else {
            rest.push(f);
        }
    }
    prioritized.extend(rest);
    prioritized.truncate(200);

    // Snapshot existing project fingerprint cache for lock-free rayon read
    let existing_cache: HashMap<String, CachedRefEntry> = state
        .ref_cache
        .read()
        .await
        .get(&root)
        .cloned()
        .unwrap_or_default();

    let root_clone = root.clone();
    let (parsed, cache_updates, cache_hits) = tokio::task::spawn_blocking(move || {
        let hits = AtomicUsize::new(0);
        let results: Vec<(String, bool, Vec<Value>, Option<TexSummary>, Option<CachedRefEntry>)> =
            prioritized
                .par_iter()
                .filter_map(|f| {
                    let is_bib = f.path.to_lowercase().ends_with(".bib");
                    if let Some(unsaved) = buffers.get(&f.path) {
                        // Never pollute disk cache with unsaved active buffer
                        return if is_bib {
                            Some((
                                f.path.clone(),
                                true,
                                parse_bib_entries(unsaved, &f.path),
                                None,
                                None,
                            ))
                        } else {
                            Some((
                                f.path.clone(),
                                false,
                                Vec::new(),
                                Some(parse_tex_summary(unsaved, &f.path)),
                                None,
                            ))
                        };
                    }
                    let abs = root_clone.join(&f.path);
                    let meta = fs::symlink_metadata(&abs).ok()?;
                    if !meta.is_file() || meta.len() > 2_000_000 {
                        return None;
                    }
                    let fp = stat_fingerprint(&meta);
                    if let Some(hit) = existing_cache.get(&f.path) {
                        if hit.fingerprint == fp && hit.is_bib == is_bib {
                            hits.fetch_add(1, Ordering::Relaxed);
                            return Some((
                                f.path.clone(),
                                is_bib,
                                hit.bib_entries.clone(),
                                hit.tex_summary.clone(),
                                None,
                            ));
                        }
                    }
                    let real = fs::canonicalize(&abs).ok()?;
                    if !inside(&root_clone, &real) {
                        return None;
                    }
                    let content = fs::read_to_string(&real).ok()?;
                    let entry = if is_bib {
                        CachedRefEntry {
                            fingerprint: fp,
                            is_bib: true,
                            bib_entries: parse_bib_entries(&content, &f.path),
                            tex_summary: None,
                        }
                    } else {
                        CachedRefEntry {
                            fingerprint: fp,
                            is_bib: false,
                            bib_entries: Vec::new(),
                            tex_summary: Some(parse_tex_summary(&content, &f.path)),
                        }
                    };
                    Some((
                        f.path.clone(),
                        is_bib,
                        entry.bib_entries.clone(),
                        entry.tex_summary.clone(),
                        Some(entry),
                    ))
                })
                .collect();

        let mut updates = Vec::new();
        let mut clean = Vec::with_capacity(results.len());
        for (p, is_bib, bibs, sum, upd) in results {
            if let Some(u) = upd {
                updates.push((p.clone(), u));
            }
            clean.push((p, is_bib, bibs, sum));
        }
        (clean, updates, hits.load(Ordering::Relaxed))
    })
    .await
    .map_err(|_| ApiError::internal("引用分析失败"))?;

    if !cache_updates.is_empty() {
        let mut map = state.ref_cache.write().await;
        let proj = map.entry(root).or_default();
        for (k, v) in cache_updates {
            proj.insert(k, v);
        }
    }

    let mut bib_entries = Vec::new();
    let mut labels = Vec::new();
    let mut outline = Vec::new();
    let mut word_counts = serde_json::Map::new();
    let mut cite_totals: HashMap<String, usize> = HashMap::new();
    let mut ref_totals: HashMap<String, usize> = HashMap::new();
    let mut macros = serde_json::Map::new();
    let mut todos = Vec::new();
    let mut all_cite_sites = Vec::new();
    let mut all_ref_sites = Vec::new();
    let mut all_img_sites = Vec::new();
    let mut all_inp_sites = Vec::new();

    for (path, is_bib, mut bibs, summary) in parsed {
        if is_bib {
            bib_entries.append(&mut bibs);
        } else if let Some(mut s) = summary {
            word_counts.insert(path.clone(), s.word_stats);
            outline.append(&mut s.outline);
            labels.append(&mut s.labels);
            todos.append(&mut s.todos);
            for (k, c) in s.cited_keys {
                *cite_totals.entry(k).or_insert(0) += c;
            }
            for (k, c) in s.referenced_labels {
                *ref_totals.entry(k).or_insert(0) += c;
            }
            for (k, ln) in s.cite_sites {
                all_cite_sites.push((path.clone(), k, ln));
            }
            for (k, ln) in s.ref_sites {
                all_ref_sites.push((path.clone(), k, ln));
            }
            for (t, ln) in s.image_sites {
                all_img_sites.push((path.clone(), t, ln));
            }
            for (t, ln) in s.input_sites {
                all_inp_sites.push((path.clone(), t, ln));
            }
            for (k, v) in s.macros {
                macros.insert(k, Value::String(v));
            }
        }
    }

    let bib_keys: HashSet<String> = bib_entries
        .iter()
        .filter_map(|b| b.get("key").and_then(|k| k.as_str()).map(String::from))
        .collect();
    let mut label_counts: HashMap<String, usize> = HashMap::new();
    for l in &labels {
        if let Some(k) = l.get("key").and_then(|v| v.as_str()) {
            *label_counts.entry(k.to_string()).or_insert(0) += 1;
        }
    }

    for b in &mut bib_entries {
        if let Some(k) = b.get("key").and_then(|v| v.as_str()).map(String::from) {
            let count = cite_totals.get(&k).copied().unwrap_or(0);
            b["citeCount"] = json!(count);
        }
    }
    for l in &mut labels {
        if let Some(k) = l.get("key").and_then(|v| v.as_str()).map(String::from) {
            let count = ref_totals.get(&k).copied().unwrap_or(0);
            let dup = label_counts.get(&k).copied().unwrap_or(0) > 1;
            l["refCount"] = json!(count);
            l["duplicate"] = json!(dup);
        }
    }

    let has_bib = !bib_entries.is_empty();
    let undefined_cites: Vec<Value> = if has_bib {
        all_cite_sites
            .into_iter()
            .filter(|(_, k, _)| !bib_keys.contains(k))
            .map(|(file, key, line)| json!({ "file": file, "key": key, "line": line }))
            .collect()
    } else {
        Vec::new()
    };
    let undefined_refs: Vec<Value> = all_ref_sites
        .into_iter()
        .filter(|(_, k, _)| !label_counts.contains_key(k))
        .map(|(file, key, line)| json!({ "file": file, "key": key, "line": line }))
        .collect();
    let missing_images: Vec<Value> = all_img_sites
        .into_iter()
        .filter(|(_, t, _)| {
            !all_paths.contains(t)
                && !all_paths.contains(&format!("{t}.png"))
                && !all_paths.contains(&format!("{t}.jpg"))
                && !all_paths.contains(&format!("{t}.pdf"))
        })
        .map(|(file, target, line)| json!({ "file": file, "target": target, "line": line }))
        .collect();
    let missing_inputs: Vec<Value> = all_inp_sites
        .into_iter()
        .filter(|(_, t, _)| !all_paths.contains(t) && !all_paths.contains(&format!("{t}.tex")))
        .map(|(file, target, line)| json!({ "file": file, "target": target, "line": line }))
        .collect();

    let issue_count =
        undefined_cites.len() + undefined_refs.len() + missing_images.len() + missing_inputs.len();

    Ok(Json(json!({
        "bib": bib_entries,
        "uncitedCount": bib_entries.iter().filter(|b| b["citeCount"] == 0).count(),
        "duplicateLabelCount": label_counts.values().filter(|&&n| n > 1).count(),
        "labels": labels,
        "projectOutline": outline,
        "wordCounts": word_counts,
        "macros": macros,
        "cacheHits": cache_hits,
        "health": {
            "hasBib": has_bib,
            "undefinedCites": undefined_cites,
            "undefinedRefs": undefined_refs,
            "missingImages": missing_images,
            "missingInputs": missing_inputs,
            "todos": todos,
            "issueCount": issue_count
        }
    })))
}

#[derive(Deserialize)]
pub struct SearchReq {
    pub query: Option<String>,
    #[serde(rename = "caseSensitive")]
    pub case_sensitive: Option<bool>,
    pub regex: Option<bool>,
    #[serde(rename = "allFiles")]
    pub all_files: Option<bool>,
    pub active: Option<Value>,
}

pub async fn api_search(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SearchReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let query = body.query.unwrap_or_default();
    if query.is_empty() {
        return Ok(Json(json!({ "matches": [], "scanned": 0, "truncated": false })));
    }
    let case_sensitive = body.case_sensitive.unwrap_or(false);
    let is_regex = body.regex.unwrap_or(false);
    let max_files = if body.all_files.unwrap_or(false) { 2000 } else { 200 };
    let pattern = if is_regex {
        query.clone()
    } else {
        regex::escape(&query)
    };
    let re = RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .size_limit(2_000_000)
        .build()
        .map_err(|_| ApiError::bad_request("正则表达式语法无效"))?;

    let buffers = extract_active_buffers(body.active.as_ref());
    let (files, _) = get_file_index(&state, false).await?;
    let text_files: Vec<FileItem> = files.into_iter().filter(|f| f.kind == "text").collect();
    let total_text = text_files.len();
    let truncated_files = total_text > max_files;
    let slice: Vec<FileItem> = text_files.into_iter().take(max_files).collect();
    let scanned = slice.len();

    // Multi-core rayon search with atomic early-stop cap at 300 matches
    let matches: Vec<Value> = tokio::task::spawn_blocking(move || {
        let total_hits = AtomicUsize::new(0);
        let mut per_file: Vec<Vec<(String, usize, Value)>> = slice
            .par_iter()
            .map(|f| {
                if total_hits.load(Ordering::Relaxed) >= 300 {
                    return Vec::new();
                }
                let content = if let Some(u) = buffers.get(&f.path) {
                    u.clone()
                } else {
                    let abs = root.join(&f.path);
                    let Ok(real) = fs::canonicalize(&abs) else {
                        return Vec::new();
                    };
                    if !inside(&root, &real) {
                        return Vec::new();
                    }
                    let Ok(c) = fs::read_to_string(&real) else {
                        return Vec::new();
                    };
                    c
                };
                let mut local = Vec::new();
                for (idx, line) in content.lines().enumerate() {
                    if total_hits.load(Ordering::Relaxed) >= 300 {
                        break;
                    }
                    if let Some(m) = re.find(line) {
                        if total_hits.fetch_add(1, Ordering::Relaxed) >= 300 {
                            break;
                        }
                        local.push((
                            f.path.clone(),
                            idx + 1,
                            json!({
                                "file": f.path,
                                "line": idx + 1,
                                "start": m.start(),
                                "length": m.end() - m.start(),
                                "text": line.chars().take(240).collect::<String>()
                            }),
                        ));
                    }
                }
                local
            })
            .collect();
        let mut flat: Vec<(String, usize, Value)> = Vec::new();
        for batch in &mut per_file {
            flat.append(batch);
        }
        flat.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        flat.truncate(300);
        flat.into_iter().map(|(_, _, v)| v).collect()
    })
    .await
    .map_err(|_| ApiError::internal("搜索失败"))?;

    Ok(Json(json!({
        "matches": matches,
        "scanned": scanned,
        "totalFiles": total_text,
        "truncated": truncated_files || matches.len() >= 300,
        "fileLimitHit": truncated_files,
        "timedOut": false
    })))
}

#[derive(Deserialize)]
pub struct BibFetchReq {
    pub identifier: Option<String>,
}

pub async fn api_bib_fetch(
    State(state): State<Arc<AppState>>,
    Json(body): Json<BibFetchReq>,
) -> ApiResult<Json<Value>> {
    let raw = body.identifier.unwrap_or_default().trim().to_string();

    if let Some(cap) = re_doi().captures(&raw) {
        let doi = &cap[1];
        let url = format!("https://doi.org/{doi}");
        let resp = state
            .http_client
            .get(&url)
            .header("Accept", "application/x-bibtex; charset=utf-8")
            .send()
            .await
            .map_err(|_| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "无法连接 doi.org"))?;
        if !resp.status().is_success() {
            return Err(ApiError::not_found("doi.org 未找到该 DOI 文献"));
        }
        let bibtex = resp.text().await.unwrap_or_default().trim().to_string();
        return Ok(Json(json!({ "ok": true, "source": "doi", "bibtex": bibtex })));
    }
    if let Some(cap) = re_arxiv().captures(&raw) {
        let id = &cap[1];
        let url = format!("https://export.arxiv.org/api/query?id_list={id}");
        let resp = state
            .http_client
            .get(&url)
            .send()
            .await
            .map_err(|_| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "无法连接 arXiv"))?;
        let xml = resp.text().await.unwrap_or_default();
        static RE_TITLE: OnceLock<Regex> = OnceLock::new();
        static RE_PUB: OnceLock<Regex> = OnceLock::new();
        static RE_AUTH: OnceLock<Regex> = OnceLock::new();
        let re_title = RE_TITLE.get_or_init(|| Regex::new(r"(?s)<entry>.*?<title>(.*?)</title>").unwrap());
        let re_pub = RE_PUB.get_or_init(|| Regex::new(r"<published>(\d{4})").unwrap());
        let re_author = RE_AUTH.get_or_init(|| Regex::new(r"<author>\s*<name>(.*?)</name>").unwrap());
        let title = re_title
            .captures(&xml)
            .map(|c| c[1].replace(['\n', '\r'], " ").trim().to_string())
            .unwrap_or_else(|| format!("arXiv:{id}"));
        let year = re_pub
            .captures(&xml)
            .map(|c| c[1].to_string())
            .unwrap_or_else(|| "2026".into());
        let authors: Vec<String> = re_author
            .captures_iter(&xml)
            .map(|c| c[1].trim().to_string())
            .collect();
        let key = format!("arxiv{}", id.replace('.', "_"));
        let bibtex = format!(
            "@misc{{{key},\n  title     = {{{title}}},\n  author    = {{{}}},\n  year      = {{{year}}},\n  eprint    = {{{id}}},\n  archivePrefix = {{arXiv}}\n}}",
            authors.join(" and ")
        );
        return Ok(Json(json!({ "ok": true, "source": "arxiv", "bibtex": bibtex })));
    }
    Err(ApiError::bad_request(
        "仅支持标准 DOI（如 10.1145/...）或 arXiv 编号（如 1706.03762）",
    ))
}
