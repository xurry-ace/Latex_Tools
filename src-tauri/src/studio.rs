// Snapshots, cross-file rename, single-file flattening and the submission ZIP. Ports of the matching functions in
// server/index.mjs with the same request and response shapes.
use crate::{analysis, files, http, state::*};
use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, StatusCode},
    response::Response,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

const SNAPSHOT_MAX_FILES: usize = 400;
const SNAPSHOT_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
const SNAPSHOT_MAX_AUTO: usize = 25;
const SNAPSHOT_MAX_MANUAL: usize = 60;

fn utf16_prefix(text: &str, units: usize) -> String {
    let mut count = 0;
    text.chars()
        .take_while(|c| {
            count += c.len_utf16();
            count <= units
        })
        .collect()
}

// ─────────────────────────────── snapshots ───────────────────────────────

fn valid_snapshot_id(id: &str) -> ApiResult<&str> {
    let ok = (6..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(id)
    } else {
        Err(ApiError::bad_request("快照编号无效"))
    }
}

fn snapshots_dir(root: &Path, create: bool) -> ApiResult<Option<PathBuf>> {
    let dot = root.join(".latex-tools");
    let snaps = dot.join("snapshots");
    for probe in [&dot, &snaps] {
        let meta = match fs::symlink_metadata(probe) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                if let Err(error) = fs::create_dir(probe) {
                    if error.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(error.into());
                    }
                }
                fs::symlink_metadata(probe)?
            }
            Err(error) => return Err(error.into()),
        };
        if meta.file_type().is_symlink() {
            return Err(ApiError::bad_request(".latex-tools 目录不能是符号链接"));
        }
        if !meta.is_dir() {
            return Err(ApiError::bad_request(".latex-tools 不是文件夹"));
        }
    }
    let real = fs::canonicalize(&snaps)?;
    if !inside(root, &real) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    Ok(Some(real))
}

/// Snapshots written by the first Rust version kept the metadata under `meta` and its hash as `digest`; both
/// layouts are read so existing history survives the upgrade.
fn normalize_record(mut record: Value) -> Value {
    if let Some(meta) = record.get("meta").cloned().filter(Value::is_object) {
        let files = record.get("files").cloned().unwrap_or_else(|| json!({}));
        record = meta;
        record["files"] = files;
    }
    normalize_meta(record)
}

fn normalize_meta(mut meta: Value) -> Value {
    if meta.get("hash").is_none() {
        if let Some(digest) = meta.get("digest").cloned() {
            meta["hash"] = digest;
        }
    }
    meta
}

fn read_index(dir: &Path) -> Vec<Value> {
    let index = dir.join("index.json");
    if let Ok(meta) = fs::symlink_metadata(&index) {
        if meta.is_file() {
            if let Some(list) = fs::read_to_string(&index).ok().and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok()) {
                return list.into_iter().map(normalize_meta).collect();
            }
        }
    }
    // Self-heal from the snapshot files when index.json is missing or corrupt.
    let mut rebuilt = Vec::new();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".json") else { continue };
        if name == "index.json" || valid_snapshot_id(id).is_err() || !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let Some(raw) = fs::read_to_string(entry.path()).ok().and_then(|r| serde_json::from_str::<Value>(&r).ok()) else {
            continue;
        };
        let record = normalize_record(raw);
        let (Some(rid), Some(files)) = (record.get("id").and_then(Value::as_str), record.get("files").and_then(Value::as_object)) else {
            continue;
        };
        rebuilt.push(json!({
            "id": rid,
            "label": record.get("label").cloned().unwrap_or(json!("")),
            "trigger": record.get("trigger").cloned().unwrap_or(json!("manual")),
            "createdAt": record.get("createdAt").cloned().unwrap_or(json!(now_ms())),
            "hash": record.get("hash").cloned().unwrap_or(json!("")),
            "fileCount": files.len(),
            "totalBytes": record.get("totalBytes").cloned().unwrap_or(json!(0))
        }));
    }
    sort_newest_first(&mut rebuilt);
    rebuilt
}

fn sort_newest_first(list: &mut [Value]) {
    let at = |v: &Value| v.get("createdAt").and_then(Value::as_f64).unwrap_or(0.0);
    list.sort_by(|a, b| at(b).partial_cmp(&at(a)).unwrap_or(std::cmp::Ordering::Equal));
}

fn write_index(dir: &Path, list: &[Value]) -> ApiResult<()> {
    let raw = serde_json::to_string_pretty(list).map_err(|_| ApiError::internal("写入快照索引失败"))?;
    fs::write(dir.join("index.json"), raw)?;
    Ok(())
}

fn read_record(dir: &Path, id: &str) -> ApiResult<Value> {
    valid_snapshot_id(id)?;
    let path = dir.join(format!("{id}.json"));
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(ApiError::not_found("快照不存在")),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(ApiError::bad_request("快照文件无效"));
    }
    let real = fs::canonicalize(&path)?;
    if !inside(dir, &real) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    let parsed: Value = fs::read_to_string(&real)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .ok_or_else(|| ApiError::bad_request("快照数据已损坏"))?;
    let record = normalize_record(parsed);
    if !record.get("files").is_some_and(Value::is_object) {
        return Err(ApiError::bad_request("快照数据格式无效"));
    }
    Ok(record)
}

fn snapshot_stamp() -> String {
    let secs = now_ms() / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm), UTC like `toISOString()`.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}{month:02}{day:02}{:02}{:02}{:02}", rem / 3600, (rem / 60) % 60, rem % 60)
}

pub async fn create_snapshot(state: &AppState, root: &Path, label: &str, trigger: &str) -> ApiResult<Value> {
    let dir = snapshots_dir(root, true)?.ok_or_else(|| ApiError::internal("无法创建快照目录"))?;
    let (all, _) = files::get_file_index(state, root, true).await?;
    let rank = |path: &str| {
        let top = !path.contains('/');
        let ext = extension_of(path);
        match () {
            _ if top && (ext == ".tex" || ext == ".bib") => 0,
            _ if matches!(ext.as_str(), ".bib" | ".cls" | ".sty") => 1,
            _ if top => 2,
            _ => 3,
        }
    };
    let mut picked: Vec<String> = all.into_iter().filter(|f| f.kind == "text").map(|f| f.path).collect();
    picked.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| a.cmp(b)));
    picked.truncate(SNAPSHOT_MAX_FILES);
    let mut files_map = Map::new();
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    for path in picked {
        let full = root.join(&path);
        let Ok(meta) = fs::symlink_metadata(&full) else { continue };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > SNAPSHOT_MAX_FILE_BYTES {
            continue;
        }
        if total + meta.len() > SNAPSHOT_MAX_TOTAL_BYTES {
            break;
        }
        let Ok(content) = fs::read_to_string(&full) else { continue };
        if total + content.len() as u64 > SNAPSHOT_MAX_TOTAL_BYTES {
            break;
        }
        total += content.len() as u64;
        hasher.update(path.as_bytes());
        hasher.update(b"\0");
        hasher.update(content.as_bytes());
        hasher.update(b"\0");
        files_map.insert(path, Value::String(content));
    }
    let hash = hex::encode(hasher.finalize())[..16].to_string();
    let index = read_index(&dir);
    if trigger != "manual" {
        if let Some(latest) = index.first().filter(|l| l.get("hash").and_then(Value::as_str) == Some(hash.as_str())) {
            return Ok(json!({ "created": false, "deduplicated": true, "snapshot": latest }));
        }
    }
    let mut rnd = [0u8; 3];
    rand::RngCore::fill_bytes(&mut rand::rng(), &mut rnd);
    let id = format!("snap-{}-{}", snapshot_stamp(), hex::encode(rnd));
    let label = if label.is_empty() {
        match trigger {
            "compile" => "编译前自动快照",
            "auto" => "自动保护快照",
            _ => "手动快照",
        }
        .to_string()
    } else {
        label.to_string()
    };
    let meta = json!({
        "id": id,
        "label": label,
        "trigger": trigger,
        "createdAt": now_ms(),
        "hash": hash,
        "fileCount": files_map.len(),
        "totalBytes": total
    });
    let mut record = meta.clone();
    record["files"] = Value::Object(files_map);
    fs::write(dir.join(format!("{id}.json")), serde_json::to_string(&record).map_err(|_| ApiError::internal("保存快照失败"))?)?;

    // Manual milestones and automatic snapshots are capped separately, newest first.
    let (mut kept, mut manual, mut auto) = (Vec::new(), 0, 0);
    for item in std::iter::once(meta.clone()).chain(index.into_iter().filter(|x| x.get("id").and_then(Value::as_str) != Some(id.as_str()))) {
        let is_manual = item.get("trigger").and_then(Value::as_str) == Some("manual");
        let (count, cap) = if is_manual { (&mut manual, SNAPSHOT_MAX_MANUAL) } else { (&mut auto, SNAPSHOT_MAX_AUTO) };
        if *count < cap {
            *count += 1;
            kept.push(item);
        } else if let Some(old) = item.get("id").and_then(Value::as_str) {
            if valid_snapshot_id(old).is_ok() {
                let _ = fs::remove_file(dir.join(format!("{old}.json")));
            }
        }
    }
    write_index(&dir, &kept)?;
    Ok(json!({ "created": true, "deduplicated": false, "snapshot": meta }))
}

pub async fn api_snapshots_list(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let mut list = match snapshots_dir(&root, false)? {
        Some(dir) => read_index(&dir),
        None => Vec::new(),
    };
    sort_newest_first(&mut list);
    Ok(reply(200, json!({ "snapshots": list })))
}

pub async fn api_snapshots_create(State(state): State<Arc<AppState>>, LenientJson(input): LenientJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let label = utf16_prefix(str_field(&input, "label").unwrap_or("").trim(), 80);
    let trigger = str_field(&input, "trigger").filter(|t| matches!(*t, "manual" | "compile" | "auto")).unwrap_or("manual");
    Ok(reply(201, create_snapshot(&state, &root, &label, trigger).await?))
}

#[derive(Deserialize)]
pub struct SnapshotQuery {
    pub id: Option<String>,
    pub path: Option<String>,
}

pub async fn api_snapshots_delete(State(state): State<Arc<AppState>>, Query(q): Query<SnapshotQuery>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let id = valid_snapshot_id(q.id.as_deref().unwrap_or(""))?.to_string();
    let dir = snapshots_dir(&root, false)?.ok_or_else(|| ApiError::not_found("快照不存在"))?;
    let path = dir.join(format!("{id}.json"));
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(ApiError::not_found("快照不存在")),
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(ApiError::bad_request("快照文件无效"));
    }
    fs::remove_file(&path)?;
    let next: Vec<Value> = read_index(&dir).into_iter().filter(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str())).collect();
    write_index(&dir, &next)?;
    Ok(reply(200, json!({ "ok": true, "id": id })))
}

fn read_current(root: &Path, rel: &str) -> Option<String> {
    let full = root.join(rel);
    let meta = fs::symlink_metadata(&full).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > SNAPSHOT_MAX_FILE_BYTES {
        return None;
    }
    fs::read_to_string(full).ok()
}

pub async fn api_snapshots_detail(State(state): State<Arc<AppState>>, Query(q): Query<SnapshotQuery>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let id = valid_snapshot_id(q.id.as_deref().unwrap_or(""))?;
    let dir = snapshots_dir(&root, false)?.ok_or_else(|| ApiError::not_found("快照不存在"))?;
    let record = read_record(&dir, id)?;
    let snap_files = record["files"].as_object().cloned().unwrap_or_default();
    let (current, _) = files::get_file_index(&state, &root, true).await?;
    let current: HashSet<String> = current.into_iter().filter(|f| f.kind == "text").map(|f| f.path).collect();
    let mut paths: Vec<String> = snap_files.keys().cloned().chain(current.iter().cloned()).collect::<HashSet<_>>().into_iter().collect();
    paths.sort();
    let files: Vec<Value> = paths
        .into_iter()
        .map(|path| {
            let snap = snap_files.get(&path).and_then(Value::as_str);
            let in_snapshot = snap_files.contains_key(&path);
            let now = if current.contains(&path) { read_current(&root, &path) } else { None };
            let status = match (in_snapshot, &now) {
                (true, None) => "deleted-now",
                (false, Some(_)) => "added-now",
                _ if snap != now.as_deref() => "modified",
                _ => "same",
            };
            json!({
                "path": path,
                "status": status,
                "inSnapshot": in_snapshot,
                "existsNow": now.is_some(),
                "snapBytes": snap.map(str::len).unwrap_or(0),
                "currentBytes": now.as_deref().map(str::len).unwrap_or(0)
            })
        })
        .collect();
    let pick = |k: &str| record.get(k).cloned().unwrap_or(Value::Null);
    Ok(reply(
        200,
        json!({
            "snapshot": {
                "id": pick("id"), "label": pick("label"), "trigger": pick("trigger"),
                "createdAt": pick("createdAt"), "fileCount": pick("fileCount"), "totalBytes": pick("totalBytes")
            },
            "files": files
        }),
    ))
}

pub async fn api_snapshots_file(State(state): State<Arc<AppState>>, Query(q): Query<SnapshotQuery>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let rel = relative_path(q.path.clone().map(Value::String).as_ref())?;
    let dir = snapshots_dir(&root, false)?.ok_or_else(|| ApiError::not_found("快照不存在"))?;
    let record = read_record(&dir, q.id.as_deref().unwrap_or(""))?;
    let snap = record["files"].get(&rel).and_then(Value::as_str);
    let current = project_file_str(&root, &rel, false, EDITABLE_EXTENSIONS).ok().and_then(|(abs, _)| {
        let meta = fs::symlink_metadata(&abs).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > SNAPSHOT_MAX_FILE_BYTES {
            return None;
        }
        fs::read_to_string(abs).ok()
    });
    Ok(reply(
        200,
        json!({
            "path": rel,
            "snapshotContent": snap.unwrap_or(""),
            "currentContent": current.as_deref().unwrap_or(""),
            "existsInSnapshot": snap.is_some(),
            "existsOnDisk": current.is_some()
        }),
    ))
}

pub async fn api_snapshots_restore(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    if state.compiling() {
        return Err(ApiError::conflict("编译正在进行，请稍候再恢复快照"));
    }
    let target = str_field(&input, "path").map(str::trim).filter(|p| !p.is_empty());
    let dir = snapshots_dir(&root, false)?.ok_or_else(|| ApiError::not_found("快照不存在"))?;
    let id = input.get("id").and_then(Value::as_str).unwrap_or("");
    let record = read_record(&dir, id)?;
    let files_obj = record["files"].as_object().cloned().unwrap_or_default();
    let mut entries: Vec<(String, String)> = Vec::new();
    if let Some(target) = target {
        let rel = relative_path_str(target)?;
        let content = files_obj.get(&rel).and_then(Value::as_str).ok_or_else(|| ApiError::not_found("快照中不包含该文件"))?;
        entries.push((rel, content.to_string()));
    } else {
        for (rel, content) in &files_obj {
            if let Some(text) = content.as_str() {
                entries.push((relative_path_str(rel)?, text.to_string()));
            }
        }
    }
    if entries.is_empty() {
        return Err(ApiError::bad_request("该快照没有可恢复的文件"));
    }
    // A safety backup first, so a restore can always be undone.
    let label = record.get("label").and_then(Value::as_str).filter(|l| !l.is_empty()).unwrap_or(id).to_string();
    let backup = create_snapshot(&state, &root, &format!("恢复「{label}」前自动备份"), "auto").await?;
    let mut restored = Vec::new();
    for (rel, content) in entries {
        let (abs, _) = project_file_str(&root, &rel, true, EDITABLE_EXTENSIONS)?;
        if fs::symlink_metadata(&abs).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(ApiError::bad_request(format!("不能覆盖符号链接文件：{rel}")));
        }
        fs::write(&abs, content)?;
        restored.push(rel);
    }
    state.invalidate_file_index().await;
    state.ref_cache.write().await.remove(&root);
    Ok(reply(200, json!({ "ok": true, "restoredFiles": restored, "backupSnapshot": backup["snapshot"] })))
}

// ─────────────────────────────── rename refactor ───────────────────────────────

/// Code before the first unescaped `%`, and the comment (with its `%`) after it.
pub fn split_code_and_comment(line: &str) -> (&str, &str) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 1,
            b'%' => return (&line[..i], &line[i..]),
            _ => {}
        }
        i += 1;
    }
    (line, "")
}

/// Replaces `from` in a comma-separated key list by exact comparison of each trimmed key, keeping the spacing:
/// `smith2020` never touches `smith2020-review` or `smith2020:survey`.
fn replace_key_list(list: &str, from: &str, to: &str) -> (String, usize) {
    let mut count = 0;
    let parts: Vec<String> = list
        .split(',')
        .map(|part| {
            let leading = &part[..part.len() - part.trim_start().len()];
            let trailing = &part[part.trim_end().len()..];
            if part.trim() == from {
                count += 1;
                format!("{leading}{to}{trailing}")
            } else {
                part.to_string()
            }
        })
        .collect();
    (parts.join(","), count)
}

fn refactor_line(line: &str, cite: bool, from: &str, to: &str, is_bib: bool) -> (String, usize) {
    static LABEL_LIST: OnceLock<Regex> = OnceLock::new();
    static CITE_LIST: OnceLock<Regex> = OnceLock::new();
    static BIB_HEAD: OnceLock<Regex> = OnceLock::new();
    let (code, comment) = split_code_and_comment(line);
    let mut count = 0;
    let next = if is_bib {
        if !cite {
            code.to_string()
        } else {
            let head = BIB_HEAD.get_or_init(|| Regex::new(r"^(\s*@[a-zA-Z]+\s*\{\s*)([^,\s}]+)(\s*,)").unwrap());
            head.replace(code, |c: &regex::Captures| {
                if &c[2] == from {
                    count += 1;
                    format!("{}{to}{}", &c[1], &c[3])
                } else {
                    c[0].to_string()
                }
            })
            .into_owned()
        }
    } else {
        let re = if cite {
            CITE_LIST.get_or_init(|| Regex::new(&format!("({})([^}}]+)(\\}})", analysis::CITE_COMMAND)).unwrap())
        } else {
            LABEL_LIST.get_or_init(|| {
                let commands = analysis::REF_COMMAND.replacen(r"\\(?:", r"\\(?:label|", 1);
                Regex::new(&format!("({commands})([^}}]+)(\\}})")).unwrap()
            })
        };
        re.replace_all(code, |c: &regex::Captures| {
            let (list, n) = replace_key_list(&c[2], from, to);
            count += n;
            format!("{}{list}{}", &c[1], &c[3])
        })
        .into_owned()
    };
    (format!("{next}{comment}"), count)
}

struct PlannedWrite {
    path: String,
    real: PathBuf,
    original: String,
    next: String,
}

pub async fn api_refactor_rename(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let cite = match str_field(&input, "kind") {
        Some("cite") => true,
        Some("label") => false,
        _ => return Err(ApiError::bad_request("重命名类型必须是 label 或 cite")),
    };
    let kind = if cite { "cite" } else { "label" };
    let pick = |a: &str, b: &str| str_field(&input, a).or_else(|| str_field(&input, b)).unwrap_or("").trim().to_string();
    let from = pick("fromKey", "from");
    let to = pick("toKey", "to");
    let dry_run = bool_field(&input, "dryRun");
    if from.is_empty() || to.is_empty() {
        return Err(ApiError::bad_request("原名称与新名称不能为空"));
    }
    if from.encode_utf16().count() > 160 || to.encode_utf16().count() > 160 {
        return Err(ApiError::bad_request("名称过长"));
    }
    let bad = |s: &str| s.chars().any(|c| matches!(c, '{' | '}' | ',' | '%' | '\r' | '\n' | '\t'));
    if bad(&from) || bad(&to) {
        return Err(ApiError::bad_request("名称不能包含花括号、逗号、百分号或换行"));
    }
    if from == to {
        return Err(ApiError::bad_request("新名称与原名称相同"));
    }
    if !dry_run && state.compiling() {
        return Err(ApiError::conflict("编译正在进行，请稍候再重命名"));
    }
    let (all, _) = files::get_file_index(&state, &root, true).await?;
    let targets: Vec<String> = all
        .into_iter()
        .filter(|f| f.kind == "text")
        .map(|f| f.path)
        .filter(|p| {
            let ext = extension_of(p);
            ext == ".tex" || (cite && ext == ".bib")
        })
        .take(500)
        .collect();
    let label_def = format!("\\label{{{to}}}");
    let bib_def = Regex::new(&format!(r"^\s*@[a-zA-Z]+\s*\{{\s*{}\s*,", regex::escape(&to))).unwrap();
    let mut planned: Vec<PlannedWrite> = Vec::new();
    let mut affected: Vec<Value> = Vec::new();
    let mut total = 0usize;
    let mut to_exists = false;
    for path in targets {
        let full = root.join(&path);
        let Ok(meta) = fs::symlink_metadata(&full) else { continue };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Some(real) = fs::canonicalize(&full).ok().filter(|r| inside(&root, r)) else { continue };
        let Ok(content) = fs::read_to_string(&real) else { continue };
        let is_bib = extension_of(&path) == ".bib";
        let eol = if content.contains("\r\n") { "\r\n" } else { "\n" };
        let mut count = 0;
        let mut preview = Vec::new();
        let mut next_lines = Vec::new();
        for (idx, raw) in content.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).enumerate() {
            if !to_exists {
                let (code, _) = split_code_and_comment(raw);
                to_exists = (!cite && !is_bib && code.contains(&label_def)) || (cite && is_bib && bib_def.is_match(code));
            }
            let (line, n) = refactor_line(raw, cite, &from, &to, is_bib);
            if n > 0 {
                count += n;
                if preview.len() < 6 {
                    preview.push(json!({ "line": idx + 1, "before": utf16_prefix(raw.trim(), 140), "after": utf16_prefix(line.trim(), 140) }));
                }
            }
            next_lines.push(line);
        }
        if count > 0 {
            total += count;
            affected.push(json!({ "path": path, "count": count, "previewLines": preview }));
            planned.push(PlannedWrite { path, real, original: content, next: next_lines.join(eol) });
        }
    }
    let warning = if to_exists { json!(format!("项目中已存在名为「{to}」的定义，重命名可能会产生重复定义")) } else { Value::Null };
    if dry_run {
        return Ok(reply(
            200,
            json!({ "dryRun": true, "kind": kind, "fromKey": from, "toKey": to, "totalReplacements": total, "filesAffected": affected, "conflictWarning": warning }),
        ));
    }
    if planned.is_empty() {
        return Ok(reply(
            200,
            json!({ "ok": true, "kind": kind, "fromKey": from, "toKey": to, "totalReplacements": 0, "modifiedFiles": [], "conflictWarning": warning }),
        ));
    }
    // Everything is checked before the first write, and a safety snapshot is taken: a file changed in between
    // stops the rename before it touches anything.
    for job in &planned {
        if fs::read_to_string(&job.real).ok().as_deref() != Some(job.original.as_str()) {
            return Err(ApiError::conflict(format!("{} 在预览后被修改，已中止重命名，请重新预览", job.path)));
        }
    }
    let _ = create_snapshot(&state, &root, &format!("重命名 {from} → {to} 前备份"), "auto").await;
    let mut written = Vec::new();
    for job in &planned {
        let meta = fs::metadata(&job.real)?;
        if let Err(error) = files::atomic_save(&job.real, &job.next, &meta) {
            let done = if written.is_empty() { "没有文件被修改".to_string() } else { format!("已修改：{}", written.join("、")) };
            return Err(ApiError::new(
                error.status.as_u16(),
                format!("{} 写入失败（{}），{done}；可在「版本快照」中恢复重命名前备份", job.path, error.message),
            ));
        }
        written.push(job.path.clone());
    }
    state.invalidate_file_index().await;
    state.ref_cache.write().await.remove(&root);
    Ok(reply(
        200,
        json!({ "ok": true, "kind": kind, "fromKey": from, "toKey": to, "totalReplacements": total, "modifiedFiles": written, "conflictWarning": warning }),
    ))
}

// ─────────────────────────────── flatten ───────────────────────────────

fn strip_tex_comments(text: &str) -> String {
    static MAGIC: OnceLock<Regex> = OnceLock::new();
    let magic = MAGIC.get_or_init(|| Regex::new(r"(?i)^\s*%!\s*TEX").unwrap());
    let mut out = Vec::new();
    for line in text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if magic.is_match(line) {
            out.push(line.to_string());
            continue;
        }
        if line.trim_start().starts_with('%') {
            continue;
        }
        out.push(split_code_and_comment(line).0.trim_end().to_string());
    }
    out.join("\n")
}

const FLATTEN_LIMIT: usize = 8 * 1024 * 1024;

struct Flattener<'a> {
    root: &'a Path,
    known: HashSet<String>,
    merged: Vec<String>,
    total: usize,
}

impl Flattener<'_> {
    fn resolve_child(&self, raw: &str, from: &str) -> Option<String> {
        let cleaned = normalize_reference_name(raw)?;
        let dir = posix_dirname(from);
        let mut candidates = vec![cleaned.clone(), format!("{cleaned}.tex")];
        if dir != "." {
            candidates.push(posix_normalize(&format!("{dir}/{cleaned}")));
            candidates.push(posix_normalize(&format!("{dir}/{cleaned}.tex")));
        }
        candidates.into_iter().find(|c| self.known.contains(c))
    }

    fn grow(&mut self, by: usize) -> ApiResult<()> {
        self.total += by;
        if self.total > FLATTEN_LIMIT {
            return Err(ApiError::new(413, "合并后的文档超过 8MB 上限"));
        }
        Ok(())
    }

    fn expand(&mut self, rel: &str, stack: &[String]) -> ApiResult<String> {
        static INPUT: OnceLock<Regex> = OnceLock::new();
        let input = INPUT.get_or_init(|| Regex::new(r"^\s*\\(input|include)\{([^}]+)\}\s*$").unwrap());
        if stack.iter().any(|s| s == rel) || stack.len() > 12 {
            return Ok(format!("% [跳过循环引用：{rel}]"));
        }
        let (abs, _) = project_file_str(self.root, rel, false, TEX_ONLY)?;
        let meta = fs::symlink_metadata(&abs)?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
            return Ok(format!("% [跳过不支持的文件：{rel}]"));
        }
        let content = fs::read_to_string(&abs)?;
        let mut next_stack = stack.to_vec();
        next_stack.push(rel.to_string());
        let mut out: Vec<String> = Vec::new();
        for line in content.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
            let (code, _) = split_code_and_comment(line);
            if let Some(c) = input.captures(code) {
                if let Some(child) = self.resolve_child(c[2].trim(), rel) {
                    if !self.merged.contains(&child) {
                        self.merged.push(child.clone());
                    }
                    let body = self.expand(&child, &next_stack)?;
                    self.grow(body.encode_utf16().count())?;
                    let include = &c[1] == "include";
                    if include {
                        out.push("\\clearpage".into());
                    }
                    out.push(format!("% >>> begin {child}"));
                    out.push(body);
                    out.push(format!("% <<< end {child}"));
                    if include {
                        out.push("\\clearpage".into());
                    }
                    continue;
                }
            }
            self.grow(line.encode_utf16().count() + 1)?;
            out.push(line.to_string());
        }
        Ok(out.join("\n"))
    }
}

pub async fn api_export_flatten(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (_, root_rel) = project_file(&root, input.get("rootFile"), false, TEX_ONLY)?;
    let (all, _) = files::get_file_index(&state, &root, true).await?;
    let known: HashSet<String> = all.into_iter().map(|f| f.path).filter(|p| p.ends_with(".tex")).collect();
    let mut flattener = Flattener { root: &root, known, merged: vec![root_rel.clone()], total: 0 };
    let mut merged = flattener.expand(&root_rel, &[])?;
    if bool_field(&input, "stripComments") {
        merged = strip_tex_comments(&merged);
    }
    Ok(reply(
        200,
        json!({
            "ok": true,
            "rootFile": root_rel,
            "content": merged,
            "filesMerged": flattener.merged,
            "lineCount": merged.split('\n').count(),
            "bytes": merged.len()
        }),
    ))
}

// ─────────────────────────────── submission ZIP ───────────────────────────────

#[derive(Deserialize)]
pub struct BundleQuery {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    #[serde(rename = "includePdf")]
    pub include_pdf: Option<String>,
}

pub async fn api_export_bundle(State(state): State<Arc<AppState>>, Query(q): Query<BundleQuery>) -> ApiResult<Response> {
    const MAX_ZIP_BYTES: u64 = 40 * 1024 * 1024;
    let root = state.require_root().await?;
    let (all, _) = files::get_file_index(&state, &root, true).await?;
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total: u64 = 0;
    for item in all {
        let full = root.join(&item.path);
        let Ok(meta) = fs::symlink_metadata(&full) else { continue };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let Some(real) = fs::canonicalize(&full).ok().filter(|r| inside(&root, r)) else { continue };
        if total + meta.len() > MAX_ZIP_BYTES {
            return Err(ApiError::new(413, "项目文件总大小超过 40MB 打包上限"));
        }
        let data = fs::read(real)?;
        total += data.len() as u64;
        entries.push((item.path, data));
    }
    let include_pdf = q.include_pdf.as_deref() != Some("0");
    if let Some(root_file) = q.root_file.as_deref().filter(|r| include_pdf && !r.is_empty()) {
        let pdf = (|| -> Option<(String, Vec<u8>)> {
            let (_, rel) = project_file_str(&root, root_file, false, TEX_ONLY).ok()?;
            let name = format!("{}.pdf", stem_of(&rel));
            let real = fs::canonicalize(build_subdir_for_read(&root, &build_id(&rel)).ok()?.join(&name)).ok()?;
            let meta = fs::metadata(&real).ok()?;
            if !inside(&root, &real) || !meta.is_file() || total + meta.len() > MAX_ZIP_BYTES {
                return None;
            }
            Some((name, fs::read(real).ok()?))
        })();
        if let Some((name, data)) = pdf.filter(|(name, _)| !entries.iter().any(|(n, _)| n == name)) {
            entries.push((name, data));
        }
    }
    if entries.is_empty() {
        return Err(ApiError::bad_request("项目里没有可打包的文件"));
    }
    let zip_bytes = tokio::task::spawn_blocking(move || -> ApiResult<Vec<u8>> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for (name, data) in &entries {
                zip.start_file(name.as_str(), options).map_err(|_| ApiError::internal("ZIP 打包失败"))?;
                zip.write_all(data).map_err(|_| ApiError::internal("ZIP 写入失败"))?;
            }
            zip.finish().map_err(|_| ApiError::internal("ZIP 结束失败"))?;
        }
        Ok(cursor.into_inner())
    })
    .await
    .map_err(|_| ApiError::internal("ZIP 任务失败"))??;
    static FOLDER: OnceLock<Regex> = OnceLock::new();
    let base = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let folder = FOLDER.get_or_init(|| Regex::new(r"[^a-zA-Z0-9_\x{4e00}-\x{9fff}-]+").unwrap()).replace_all(&base, "-").to_string();
    let folder = if folder.is_empty() { "latex-project".to_string() } else { folder };
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_DISPOSITION, http::content_disposition("attachment", &format!("{folder}-submission.zip")))
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_LENGTH, zip_bytes.len())
        .body(Body::from(zip_bytes))
        .unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_touches_only_exact_keys() {
        let (line, n) = refactor_line(r"见 \cite{wang2020-review} 与 \parencite[p.~2]{li2019, wang2020}", true, "wang2020", "wang2020a", false);
        assert_eq!(line, r"见 \cite{wang2020-review} 与 \parencite[p.~2]{li2019, wang2020a}");
        assert_eq!(n, 1);
        let (line, n) = refactor_line(r"如\cref{fig:a,fig:b}所示 % \ref{fig:a}", false, "fig:a", "fig:new", false);
        assert_eq!(line, r"如\cref{fig:new,fig:b}所示 % \ref{fig:a}");
        assert_eq!(n, 1);
        let (line, n) = refactor_line("@article{wang2020,", true, "wang2020", "wang2020a", true);
        assert_eq!((line.as_str(), n), ("@article{wang2020a,", 1));
    }

    #[test]
    fn snapshot_stamp_shape() {
        let stamp = snapshot_stamp();
        assert_eq!(stamp.len(), 14);
        assert!(stamp.starts_with("20"));
    }
}
