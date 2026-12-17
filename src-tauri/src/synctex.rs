// SyncTeX: source line ⇄ PDF position. A port of `loadSyncTex` / `forwardSyncTex` / `reverseSyncTex` in
// server/index.mjs, answering with the same `{ found, ... }` shape the editor reads.
use crate::{files, state::*};
use axum::{extract::State, response::Response};
use flate2::read::GzDecoder;
use regex::Regex;
use serde_json::json;
use std::{
    collections::HashMap,
    io::Read,
    path::Path,
    sync::{Arc, OnceLock},
};

#[derive(Debug, Clone)]
pub struct SyncRecord {
    pub page: u64,
    pub file: String,
    pub line: u64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub d: f64,
    pub is_box: bool,
}

#[derive(Debug, Clone)]
struct LineEntry {
    record: SyncRecord,
    preferred: bool,
    order: usize,
}

#[derive(Debug, Default)]
struct FileLines {
    compact: bool,
    lines: HashMap<u64, LineEntry>,
}

#[derive(Debug, Default)]
pub struct SyncTexData {
    files: HashMap<String, FileLines>,
    pages: HashMap<u64, Vec<SyncRecord>>,
}

/// Keep the best record for each source line, plus the drawable records on each page.
fn index_record(index: &mut SyncTexData, order: usize, record: SyncRecord) {
    let compact = record.h + record.d <= 260.0;
    if compact {
        index.pages.entry(record.page).or_default().push(record.clone());
    }
    let replace = match index.files.get(&record.file) {
        None => true,
        // Tall boxes are a fallback only when the entire source file lacks compact records.
        Some(existing) => compact && !existing.compact,
    };
    if replace {
        index.files.insert(record.file.clone(), FileLines { compact, lines: HashMap::new() });
    }
    let file = index.files.get_mut(&record.file).unwrap();
    if file.compact != compact {
        return;
    }
    let preferred = record.is_box && record.w > 8.0 && record.h + record.d < 140.0;
    let keep = match file.lines.get(&record.line) {
        None => true,
        Some(previous) => preferred && !previous.preferred,
    };
    if keep {
        file.lines.insert(record.line, LineEntry { record, preferred, order });
    }
}

fn parse_number(rest: &str, fallback: f64) -> f64 {
    rest.trim().parse::<f64>().ok().filter(|v| *v != 0.0 && v.is_finite()).unwrap_or(fallback)
}

fn parse_synctex(raw: &str, root: &Path, known: &[String]) -> SyncTexData {
    static INPUT: OnceLock<Regex> = OnceLock::new();
    static BOX: OnceLock<Regex> = OnceLock::new();
    static NODE: OnceLock<Regex> = OnceLock::new();
    let input_re = INPUT.get_or_init(|| Regex::new(r"^Input:(\d+):(.+)$").unwrap());
    let box_re = BOX.get_or_init(|| Regex::new(r"^\((\d+),(\d+):(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)").unwrap());
    let node_re = NODE.get_or_init(|| Regex::new(r"^[xkghv$](\d+),(\d+):(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?").unwrap());

    let lines: Vec<&str> = raw.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut tags: HashMap<u64, String> = HashMap::new();
    let (mut magnification, mut unit, mut x_offset, mut y_offset) = (1000.0, 1.0, 0.0, 0.0);
    for line in &lines {
        if let Some(rest) = line.strip_prefix("Magnification:") {
            magnification = parse_number(rest, 1000.0);
        } else if let Some(rest) = line.strip_prefix("Unit:") {
            unit = parse_number(rest, 1.0);
        } else if let Some(rest) = line.strip_prefix("X Offset:") {
            x_offset = parse_number(rest, 0.0);
        } else if let Some(rest) = line.strip_prefix("Y Offset:") {
            y_offset = parse_number(rest, 0.0);
        } else if let Some(c) = input_re.captures(line) {
            let Ok(tag) = c[1].parse::<u64>() else { continue };
            let raw_input = c[2].trim();
            if raw_input.is_empty() {
                continue;
            }
            let candidate = if raw_input.starts_with('/') { Path::new(raw_input).to_path_buf() } else { root.join(raw_input) };
            let resolved = match std::fs::canonicalize(&candidate) {
                Ok(real) => {
                    if inside(root, &real) {
                        let rel = real.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                        known.contains(&rel).then_some(rel)
                    } else {
                        None
                    }
                }
                Err(_) => resolve_project_path(raw_input, known),
            };
            if let Some(rel) = resolved {
                tags.insert(tag, rel);
            }
        }
    }

    // SyncTeX positions are scaled points; PDF.js works in big points (1 bp = 65781.76 sp).
    let scale = (unit * (magnification / 1000.0)) / 65781.76;
    let to_bp = |v: f64| v * scale;
    let mut data = SyncTexData::default();
    let mut order = 0usize;
    let mut page = 0u64;
    for line in &lines {
        let Some(first) = line.chars().next() else { continue };
        match first {
            '{' => {
                if let Ok(p) = line[1..].trim().parse::<u64>() {
                    if p > 0 {
                        page = p;
                    }
                }
                continue;
            }
            '}' => {
                page = 0;
                continue;
            }
            _ => {}
        }
        if page == 0 {
            continue;
        }
        let num = |c: &regex::Captures, i: usize| c.get(i).and_then(|m| m.as_str().parse::<f64>().ok());
        if first == '(' {
            let Some(c) = box_re.captures(line) else { continue };
            let Some(file) = c[1].parse::<u64>().ok().and_then(|t| tags.get(&t)) else { continue };
            let line_no = c[2].parse::<u64>().unwrap_or(0);
            if line_no == 0 {
                continue;
            }
            let record = SyncRecord {
                page,
                file: file.clone(),
                line: line_no,
                x: to_bp(num(&c, 3).unwrap_or(0.0) + x_offset),
                y: to_bp(num(&c, 4).unwrap_or(0.0) + y_offset),
                w: to_bp(num(&c, 5).unwrap_or(0.0)).max(0.0),
                h: to_bp(num(&c, 6).unwrap_or(0.0)).max(0.0),
                d: to_bp(num(&c, 7).unwrap_or(0.0)).max(0.0),
                is_box: true,
            };
            index_record(&mut data, order, record);
            order += 1;
        } else if matches!(first, 'x' | 'k' | 'g' | 'h' | 'v' | '$') {
            let Some(c) = node_re.captures(line) else { continue };
            let Some(file) = c[1].parse::<u64>().ok().and_then(|t| tags.get(&t)) else { continue };
            let line_no = c[2].parse::<u64>().unwrap_or(0);
            if line_no == 0 {
                continue;
            }
            // Width, height and depth are optional on these nodes; an absent one takes the usual glyph size.
            let opt = |i: usize, fallback: f64| match c.get(i).map(|m| m.as_str()) {
                Some(s) if !s.is_empty() => to_bp(s.parse::<f64>().unwrap_or(0.0)).max(0.0),
                _ => fallback,
            };
            let record = SyncRecord {
                page,
                file: file.clone(),
                line: line_no,
                x: to_bp(num(&c, 3).unwrap_or(0.0) + x_offset),
                y: to_bp(num(&c, 4).unwrap_or(0.0) + y_offset),
                w: opt(5, 0.0),
                h: opt(6, 10.0),
                d: opt(7, 3.0),
                is_box: false,
            };
            index_record(&mut data, order, record);
            order += 1;
        }
    }
    data
}

async fn load_synctex(state: &AppState, root: &Path, root_rel: &str) -> Option<Arc<SyncTexData>> {
    use std::os::unix::fs::MetadataExt;
    let gz = root.join(".latex-tools").join("build").join(build_id(root_rel)).join(format!("{}.synctex.gz", stem_of(root_rel)));
    let real = std::fs::canonicalize(&gz).ok()?;
    if !inside(root, &real) {
        return None;
    }
    let meta = std::fs::metadata(&real).ok()?;
    if !meta.is_file() || meta.len() > 25_000_000 {
        return None;
    }
    // A replaced map with the same size and timestamp still gets a new inode/ctime, so it is never served stale.
    let key = format!(
        "{}:{}:{}:{}:{}:{}:{}",
        root.display(),
        real.display(),
        meta.dev(),
        meta.ino(),
        mtime_ns(&meta),
        meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128,
        meta.len()
    );
    if let Some((_, hit)) = state.synctex_cache.read().await.iter().find(|(k, _)| *k == key) {
        return Some(hit.clone());
    }
    let known = files::file_paths(state, root).await;
    let root_owned = root.to_path_buf();
    let parsed = tokio::task::spawn_blocking(move || {
        let bytes = std::fs::read(&real).ok()?;
        let mut text = String::new();
        GzDecoder::new(&bytes[..]).read_to_string(&mut text).ok()?;
        Some(parse_synctex(&text, &root_owned, &known))
    })
    .await
    .ok()??;
    let data = Arc::new(parsed);
    let mut cache = state.synctex_cache.write().await;
    if cache.len() >= 4 {
        cache.remove(0);
    }
    cache.push((key, data.clone()));
    Some(data)
}

fn nearest(lines: &HashMap<u64, LineEntry>, target: f64) -> Option<&SyncRecord> {
    if !target.is_finite() {
        return None;
    }
    if target.fract() == 0.0 {
        if let Some(exact) = lines.get(&(target as u64)) {
            return Some(&exact.record);
        }
    }
    // At most 80 lines of drift, probed outwards; ties go to the preferred box, then to document order.
    let (floor, ceil) = (target.floor() as i64, target.ceil() as i64);
    let get = |line: i64| if line > 0 { lines.get(&(line as u64)) } else { None };
    for offset in 0..=80i64 {
        let lower = floor - offset;
        let upper = ceil + offset;
        let left = if target - lower as f64 <= 80.0 { get(lower) } else { None };
        let right = if upper as f64 - target <= 80.0 { get(upper) } else { None };
        match (left, right) {
            (None, None) => continue,
            (None, Some(r)) => return Some(&r.record),
            (Some(l), None) => return Some(&l.record),
            (Some(l), Some(r)) => {
                let (dl, dr) = (target - lower as f64, upper as f64 - target);
                if dl != dr {
                    return Some(if dl < dr { &l.record } else { &r.record });
                }
                if l.preferred != r.preferred {
                    return Some(if l.preferred { &l.record } else { &r.record });
                }
                return Some(if l.order < r.order { &l.record } else { &r.record });
            }
        }
    }
    None
}

pub async fn api_synctex_forward(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (_, root_rel) = project_file(&root, input.get("rootFile"), false, TEX_ONLY)?;
    let (_, file_rel) = project_file(&root, input.get("file"), false, TEX_ONLY)?;
    let target = num_field(&input, "line").filter(|n| *n != 0.0).unwrap_or(1.0).max(1.0);
    let data = load_synctex(&state, &root, &root_rel).await;
    let best = data.as_ref().and_then(|d| d.files.get(&file_rel)).and_then(|f| nearest(&f.lines, target));
    let Some(best) = best else {
        return Ok(reply(200, json!({ "found": false })));
    };
    let h = if best.h != 0.0 { best.h } else { 10.0 };
    let d = if best.d != 0.0 { best.d } else { 3.0 };
    let w = if best.w != 0.0 { best.w } else { 48.0 };
    Ok(reply(
        200,
        json!({
            "found": true,
            "page": best.page,
            "file": best.file,
            "line": best.line,
            "x": round1(best.x),
            "y": round1(best.y - h),
            "width": round1(w.max(36.0)),
            "height": round1((h + d).max(14.0))
        }),
    ))
}

pub async fn api_synctex_reverse(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (_, root_rel) = project_file(&root, input.get("rootFile"), false, TEX_ONLY)?;
    let page = num_field(&input, "page").filter(|n| *n != 0.0).unwrap_or(1.0).max(1.0);
    let x = num_field(&input, "x").unwrap_or(0.0);
    let y = num_field(&input, "y").unwrap_or(0.0);
    let data = load_synctex(&state, &root, &root_rel).await;
    let records = if page.fract() == 0.0 { data.as_ref().and_then(|d| d.pages.get(&(page as u64))) } else { None };
    let Some(records) = records.filter(|r| !r.is_empty()) else {
        return Ok(reply(200, json!({ "found": false })));
    };
    let or = |v: f64, fallback: f64| if v != 0.0 { v } else { fallback };
    let mut best: Option<&SyncRecord> = None;
    let mut best_score = f64::INFINITY;
    let mut best_dy = f64::INFINITY;
    for r in records {
        let top = r.y - or(r.h, 10.0).max(8.0) - 2.0;
        let bottom = r.y + or(r.d, 3.0).max(3.0) + 2.0;
        let left = r.x - 4.0;
        let right = r.x + or(r.w, 12.0).max(12.0) + 4.0;
        let dy = if y < top { top - y } else if y > bottom { y - bottom } else { 0.0 };
        let dx = if x < left { left - x } else if x > right { x - right } else { 0.0 };
        let score = dy * 10.0 + dx + if r.is_box { 0.5 + r.w * 0.002 } else { 0.0 };
        if score < best_score {
            best_score = score;
            best_dy = dy;
            best = Some(r);
        }
    }
    match best {
        Some(r) if best_dy <= 80.0 => Ok(reply(200, json!({ "found": true, "file": r.file, "line": r.line }))),
        _ => Ok(reply(200, json!({ "found": false }))),
    }
}
