use crate::state::*;
use axum::{extract::State, Json};
use flate2::read::GzDecoder;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Debug, Clone)]
pub struct SyncRecord {
    pub file: String,
    pub line: usize,
    pub page: usize,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone)]
pub struct SyncTexData {
    pub by_file: HashMap<String, Vec<SyncRecord>>,
    pub by_page: HashMap<usize, Vec<SyncRecord>>,
    pub page_sizes: HashMap<usize, (f64, f64)>,
}

fn parse_synctex_gz(gz_path: &Path, root: &Path) -> Option<SyncTexData> {
    let bytes = fs::read(gz_path).ok()?;
    let mut dec = GzDecoder::new(&bytes[..]);
    let mut text = String::new();
    dec.read_to_string(&mut text).ok()?;

    let mut inputs: HashMap<usize, String> = HashMap::new();
    let mut by_file: HashMap<String, Vec<SyncRecord>> = HashMap::new();
    let mut by_page: HashMap<usize, Vec<SyncRecord>> = HashMap::new();
    let mut page_sizes: HashMap<usize, (f64, f64)> = HashMap::new();
    let mut unit = 1.0f64;
    let mut mag = 1000.0f64;
    let mut x_off = 0.0f64;
    let mut y_off = 0.0f64;
    let mut cur_page = 0usize;

    let scale_factor = |u: f64, m: f64| (u * m / 1000.0) / 65536.0;

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Unit:") {
            if let Ok(v) = rest.trim().parse::<f64>() {
                unit = v;
            }
        } else if let Some(rest) = line.strip_prefix("Magnification:") {
            if let Ok(v) = rest.trim().parse::<f64>() {
                mag = v;
            }
        } else if let Some(rest) = line.strip_prefix("X Offset:") {
            if let Ok(v) = rest.trim().parse::<f64>() {
                x_off = v;
            }
        } else if let Some(rest) = line.strip_prefix("Y Offset:") {
            if let Ok(v) = rest.trim().parse::<f64>() {
                y_off = v;
            }
        } else if let Some(rest) = line.strip_prefix("Input:") {
            if let Some((tag_s, raw_path)) = rest.split_once(':') {
                if let Ok(tag) = tag_s.trim().parse::<usize>() {
                    let p = PathBuf::from(raw_path.trim());
                    let resolved = if p.is_absolute() { p } else { root.join(p) };
                    if let Ok(real) = fs::canonicalize(&resolved) {
                        if inside(root, &real) {
                            if let Ok(rel) = real.strip_prefix(root) {
                                inputs.insert(tag, rel.to_string_lossy().replace('\\', "/"));
                            }
                        }
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix('{') {
            if let Ok(p) = rest.trim().parse::<usize>() {
                cur_page = p;
                page_sizes.entry(cur_page).or_insert((595.28, 841.89));
            }
        } else if cur_page > 0
            && (line.starts_with('h')
                || line.starts_with('v')
                || line.starts_with('x')
                || line.starts_with('k')
                || line.starts_with('g')
                || line.starts_with('[')
                || line.starts_with('('))
        {
            // Format: <kind><tag>,<line>:<h>,<v>:<W>,<H>,<D>
            let rest = &line[1..];
            let Some((left, coords)) = rest.split_once(':') else {
                continue;
            };
            let Some((tag_s, line_s)) = left.split_once(',') else {
                continue;
            };
            let Ok(tag) = tag_s.parse::<usize>() else { continue };
            let Some(file_rel) = inputs.get(&tag) else { continue };
            let line_num = line_s
                .split(',')
                .next()
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if line_num == 0 {
                continue;
            }
            let mut parts = coords.split(':');
            let hv = parts.next().unwrap_or("");
            let whd = parts.next().unwrap_or("");
            let mut hv_it = hv.split(',');
            let h_raw = hv_it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            let v_raw = hv_it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            let mut wh_it = whd.split(',');
            let w_raw = wh_it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
            let ht_raw = wh_it.next().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);

            let sf = scale_factor(unit, mag);
            let x = (h_raw + x_off) * sf;
            let y = (v_raw + y_off) * sf;
            let w = (w_raw * sf).abs().max(12.0);
            let h = (ht_raw * sf).abs().max(10.0);
            let rec = SyncRecord {
                file: file_rel.clone(),
                line: line_num,
                page: cur_page,
                x,
                y,
                w,
                h,
            };
            by_file.entry(file_rel.clone()).or_default().push(rec.clone());
            by_page.entry(cur_page).or_default().push(rec);
        }
    }

    for recs in by_file.values_mut() {
        recs.sort_by_key(|r| r.line);
    }
    for recs in by_page.values_mut() {
        recs.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap_or(std::cmp::Ordering::Equal));
    }

    Some(SyncTexData {
        by_file,
        by_page,
        page_sizes,
    })
}

pub async fn load_synctex(state: &AppState, root_file: &str) -> Option<Arc<SyncTexData>> {
    let root = state.require_root().await.ok()?;
    let rel = normalize_rel_path(root_file).ok()?;
    let stem = Path::new(&rel).file_stem()?.to_str()?;
    let gz_path = crate::compiler::build_dir_for(&root, &rel).join(format!("{stem}.synctex.gz"));
    let meta = fs::metadata(&gz_path).ok()?;
    let fp = format!("{}-{}", mtime_ms(&meta), meta.len());
    {
        let cache = state.synctex_cache.read().await;
        if let Some(hit) = cache.get(&gz_path) {
            if hit.fingerprint == fp {
                return Some(hit.data.clone());
            }
        }
    }
    let gz_clone = gz_path.clone();
    let root_clone = root.clone();
    let parsed = tokio::task::spawn_blocking(move || parse_synctex_gz(&gz_clone, &root_clone))
        .await
        .ok()??;
    let arc = Arc::new(parsed);
    state.synctex_cache.write().await.insert(
        gz_path,
        CachedSyncTex {
            fingerprint: fp,
            data: arc.clone(),
        },
    );
    Some(arc)
}

#[derive(Deserialize)]
pub struct ForwardSyncReq {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    pub file: Option<String>,
    pub line: Option<usize>,
}

pub async fn api_synctex_forward(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ForwardSyncReq>,
) -> ApiResult<Json<Value>> {
    let root_file = body.root_file.as_deref().unwrap_or("");
    let file = body.file.as_deref().unwrap_or(root_file);
    let target_line = body.line.unwrap_or(1).max(1);
    let Some(data) = load_synctex(&state, root_file).await else {
        return Ok(Json(json!({ "ok": false, "reason": "暂无同步定位信息，请先编译 PDF" })));
    };
    let rel = normalize_rel_path(file).unwrap_or_else(|_| file.to_string());
    let Some(recs) = data.by_file.get(&rel) else {
        return Ok(Json(json!({ "ok": false, "reason": "当前文件没有同步定位点" })));
    };
    // O(log N) binary search on pre-sorted line list
    let idx = recs.partition_point(|r| r.line < target_line);
    let best = match (idx.checked_sub(1).and_then(|i| recs.get(i)), recs.get(idx)) {
        (Some(a), Some(b)) => {
            if a.line.abs_diff(target_line) <= b.line.abs_diff(target_line) { Some(a) } else { Some(b) }
        }
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let Some(hit) = best else {
        return Ok(Json(json!({ "ok": false })));
    };
    let (pw, ph) = data.page_sizes.get(&hit.page).copied().unwrap_or((595.28, 841.89));
    Ok(Json(json!({
        "ok": true,
        "page": hit.page,
        "x": hit.x.clamp(0.0, pw),
        "y": hit.y.clamp(0.0, ph),
        "width": hit.w,
        "height": hit.h,
        "line": hit.line
    })))
}

#[derive(Deserialize)]
pub struct ReverseSyncReq {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    pub page: Option<usize>,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

pub async fn api_synctex_reverse(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ReverseSyncReq>,
) -> ApiResult<Json<Value>> {
    let root_file = body.root_file.as_deref().unwrap_or("");
    let page = body.page.unwrap_or(1).max(1);
    let x = body.x.unwrap_or(0.0).clamp(0.0, 2000.0);
    let y = body.y.unwrap_or(0.0).clamp(0.0, 3000.0);
    let Some(data) = load_synctex(&state, root_file).await else {
        return Ok(Json(json!({ "ok": false, "reason": "暂无同步定位信息，请先编译 PDF" })));
    };
    let Some(recs) = data.by_page.get(&page) else {
        return Ok(Json(json!({ "ok": false, "reason": "该页没有同步定位点" })));
    };
    // O(log N) windowed search around target y coordinate
    let idx = recs.partition_point(|r| r.y < y);
    let lo = idx.saturating_sub(64);
    let hi = (idx + 64).min(recs.len());
    let best = recs[lo..hi].iter().min_by(|a, b| {
        let da = (a.y - y).powi(2) * 4.0 + (a.x - x).powi(2);
        let db = (b.y - y).powi(2) * 4.0 + (b.x - x).powi(2);
        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
    });
    let Some(hit) = best else {
        return Ok(Json(json!({ "ok": false })));
    };
    Ok(Json(json!({
        "ok": true,
        "file": hit.file,
        "line": hit.line
    })))
}
