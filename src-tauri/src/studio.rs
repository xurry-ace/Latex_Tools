use crate::{files::get_file_index, state::*};
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rand::RngCore;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use zip::write::SimpleFileOptions;

fn snapshots_dir(root: &Path, create: bool) -> ApiResult<PathBuf> {
    let dir = root.join(".latex-tools").join("snapshots");
    if create {
        fs::create_dir_all(&dir).map_err(|_| ApiError::internal("无法创建快照目录"))?;
    }
    if !dir.exists() {
        return Ok(dir);
    }
    let real = fs::canonicalize(&dir).map_err(|_| ApiError::bad_request("快照目录非法"))?;
    if !inside(root, &real) {
        return Err(ApiError::bad_request("快照目录越界"));
    }
    Ok(real)
}

fn read_snapshot_index(dir: &Path) -> Vec<Value> {
    let p = dir.join("index.json");
    let Ok(raw) = fs::read_to_string(&p) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Value>>(&raw).unwrap_or_default()
}

fn write_snapshot_index(dir: &Path, list: &[Value]) -> ApiResult<()> {
    let p = dir.join("index.json");
    let raw = serde_json::to_string_pretty(list).map_err(|_| ApiError::internal("序列化快照索引失败"))?;
    fs::write(p, raw).map_err(|_| ApiError::internal("写入快照索引失败"))
}

pub async fn api_snapshots_list(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let dir = snapshots_dir(&root, false)?;
    let list = if dir.exists() {
        read_snapshot_index(&dir)
    } else {
        Vec::new()
    };
    Ok(Json(json!({ "snapshots": list })))
}

#[derive(Deserialize, Default)]
pub struct SnapshotCreateReq {
    pub label: Option<String>,
    pub trigger: Option<String>,
}

pub async fn api_snapshots_create(
    State(state): State<Arc<AppState>>,
    body: Option<Json<SnapshotCreateReq>>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let root = state.require_root().await?;
    let req = body.map(|b| b.0).unwrap_or_default();
    let dir = snapshots_dir(&root, true)?;
    let (files, _) = get_file_index(&state, true).await?;
    let text_files: Vec<FileItem> = files.into_iter().filter(|f| f.kind == "text").collect();

    let mut snap_files = serde_json::Map::new();
    let mut hasher = Sha256::new();
    for f in &text_files {
        let abs = root.join(&f.path);
        let Ok(real) = fs::canonicalize(&abs) else { continue };
        if !inside(&root, &real) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&real) else { continue };
        hasher.update(f.path.as_bytes());
        hasher.update(b"\0");
        hasher.update(content.as_bytes());
        hasher.update(b"\0");
        snap_files.insert(f.path.clone(), Value::String(content));
    }
    let digest = hex::encode(hasher.finalize());
    let mut index = read_snapshot_index(&dir);
    let trigger = req.trigger.unwrap_or_else(|| "manual".into());
    if trigger != "manual" {
        if let Some(latest) = index.first() {
            if latest.get("digest").and_then(|v| v.as_str()) == Some(digest.as_str()) {
                return Ok((
                    StatusCode::CREATED,
                    Json(json!({ "created": true, "deduplicated": true, "snapshot": latest })),
                ));
            }
        }
    }

    let mut rnd = [0u8; 4];
    rand::rng().fill_bytes(&mut rnd);
    let id = format!("snap-{}-{}", now_ms(), hex::encode(rnd));
    let label = req
        .label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "自动快照".into());
    let meta = json!({
        "id": id,
        "label": label,
        "trigger": trigger,
        "createdAt": now_ms(),
        "fileCount": snap_files.len(),
        "digest": digest
    });
    let record = json!({ "meta": meta, "files": snap_files });
    fs::write(
        dir.join(format!("{id}.json")),
        serde_json::to_string(&record).unwrap(),
    )
    .map_err(|_| ApiError::internal("保存快照失败"))?;
    index.insert(0, meta.clone());
    if index.len() > 60 {
        for old in index.drain(60..) {
            if let Some(oid) = old.get("id").and_then(|v| v.as_str()) {
                let _ = fs::remove_file(dir.join(format!("{oid}.json")));
            }
        }
    }
    write_snapshot_index(&dir, &index)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "created": true, "deduplicated": false, "snapshot": meta })),
    ))
}

#[derive(Deserialize)]
pub struct SnapshotIdQuery {
    pub id: Option<String>,
    pub path: Option<String>,
}

fn valid_snap_id(id: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^snap-[0-9]+-[a-f0-9]{8}$").unwrap())
        .is_match(id)
}

pub async fn api_snapshots_detail(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SnapshotIdQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let id = q.id.unwrap_or_default();
    if !valid_snap_id(&id) {
        return Err(ApiError::bad_request("快照 ID 无效"));
    }
    let dir = snapshots_dir(&root, false)?;
    let raw = fs::read_to_string(dir.join(format!("{id}.json")))
        .map_err(|_| ApiError::not_found("快照不存在"))?;
    let rec: Value = serde_json::from_str(&raw).map_err(|_| ApiError::internal("快照已损坏"))?;
    let files_obj = rec
        .get("files")
        .and_then(|f| f.as_object())
        .cloned()
        .unwrap_or_default();
    let mut diffs = Vec::new();
    for (rel, val) in &files_obj {
        let current = resolve_project_file(&root, rel, false, &editable_extensions())
            .ok().and_then(|(path, _)| fs::read_to_string(path).ok());
        let status = if current.is_none() { "deleted-now" }
            else if current.as_deref() == val.as_str() { "same" } else { "modified" };
        diffs.push(json!({ "path": rel, "status": status, "inSnapshot": true }));
    }
    for file in get_file_index(&state, true).await?.0 {
        if file.kind == "text" && !files_obj.contains_key(&file.path) {
            diffs.push(json!({ "path": file.path, "status": "added-now", "inSnapshot": false }));
        }
    }
    Ok(Json(json!({ "snapshot": rec.get("meta"), "files": diffs })))
}

pub async fn api_snapshots_file(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SnapshotIdQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let id = q.id.unwrap_or_default();
    let rel = q.path.unwrap_or_default();
    if !valid_snap_id(&id) {
        return Err(ApiError::bad_request("快照 ID 无效"));
    }
    let dir = snapshots_dir(&root, false)?;
    let raw = fs::read_to_string(dir.join(format!("{id}.json")))
        .map_err(|_| ApiError::not_found("快照不存在"))?;
    let rec: Value = serde_json::from_str(&raw).map_err(|_| ApiError::internal("快照已损坏"))?;
    let content = rec
        .get("files")
        .and_then(|f| f.get(&rel))
        .and_then(|v| v.as_str());
    let current = resolve_project_file(&root, &rel, false, &editable_extensions())
        .ok().and_then(|(path, _)| fs::read_to_string(path).ok());
    if current.is_none() && content.is_none() {
        return Err(ApiError::not_found("文件不存在"));
    }
    Ok(Json(json!({
        "path": rel, "snapshotContent": content.unwrap_or_default(),
        "currentContent": current.as_deref().unwrap_or_default(),
        "existsInSnapshot": content.is_some(), "existsOnDisk": current.is_some()
    })))
}

#[derive(Deserialize)]
pub struct SnapshotRestoreReq {
    pub id: Option<String>,
    pub path: Option<String>,
}

pub async fn api_snapshots_restore(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SnapshotRestoreReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再恢复快照"));
    }
    let id = body.id.unwrap_or_default();
    if !valid_snap_id(&id) {
        return Err(ApiError::bad_request("快照 ID 无效"));
    }
    // Auto safety backup before restoring
    let _backup = api_snapshots_create(
        State(state.clone()),
        Some(Json(SnapshotCreateReq {
            label: Some("恢复快照前自动备份".into()),
            trigger: Some("auto-backup".into()),
        })),
    )
    .await?;

    let dir = snapshots_dir(&root, false)?;
    let raw = fs::read_to_string(dir.join(format!("{id}.json")))
        .map_err(|_| ApiError::not_found("快照不存在"))?;
    let rec: Value = serde_json::from_str(&raw).map_err(|_| ApiError::internal("快照已损坏"))?;
    let files_obj = rec
        .get("files")
        .and_then(|f| f.as_object())
        .ok_or_else(|| ApiError::internal("快照内容无效"))?;

    let mut restored = Vec::new();
    for (rel, val) in files_obj {
        if let Some(only) = body.path.as_deref() {
            if rel != only {
                continue;
            }
        }
        let Some(text) = val.as_str() else { continue };
        let (abs, clean_rel) = resolve_project_file(&root, rel, true, &editable_extensions())?;
        if let Some(p) = abs.parent() {
            fs::create_dir_all(p).map_err(|_| ApiError::internal("创建目录失败"))?;
        }
        if abs.exists() {
            let (real, _) = resolve_project_file(&root, rel, false, &editable_extensions())?;
            let meta = fs::metadata(&real).map_err(|_| ApiError::conflict("文件已变化"))?;
            crate::files::atomic_save(&real, text, &meta)?;
        } else {
            fs::OpenOptions::new().create_new(true).write(true).open(&abs)
                .and_then(|mut file| file.write_all(text.as_bytes()))
                .map_err(|_| ApiError::internal("恢复写入失败"))?;
        }
        restored.push(clean_rel);
    }
    state.invalidate_file_index().await;
    Ok(Json(json!({ "ok": true, "restored": restored })))
}

pub async fn api_snapshots_delete(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SnapshotIdQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let id = q.id.unwrap_or_default();
    if !valid_snap_id(&id) {
        return Err(ApiError::bad_request("快照 ID 无效"));
    }
    let dir = snapshots_dir(&root, false)?;
    let _ = fs::remove_file(dir.join(format!("{id}.json")));
    let mut index = read_snapshot_index(&dir);
    index.retain(|v| v.get("id").and_then(|s| s.as_str()) != Some(id.as_str()));
    write_snapshot_index(&dir, &index)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct RefactorReq {
    pub kind: Option<String>,
    #[serde(alias = "fromKey")]
    pub from: Option<String>,
    #[serde(alias = "toKey")]
    pub to: Option<String>,
    #[serde(rename = "dryRun")]
    pub dry_run: Option<bool>,
}

pub async fn api_refactor_rename(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RefactorReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let kind = body.kind.as_deref().unwrap_or("label");
    let from = body.from.as_deref().unwrap_or("").trim();
    let to = body.to.as_deref().unwrap_or("").trim();
    let dry_run = body.dry_run.unwrap_or(false);
    if from.is_empty() || to.is_empty() || from == to {
        return Err(ApiError::bad_request("原名称与新名称无效"));
    }
    let (files, _) = get_file_index(&state, true).await?;
    let esc_from = regex::escape(from);
    let re_tex = if kind == "cite" {
        Regex::new(&format!(
            r"(\\(?:cite[a-z]*|parencite|textcite|autocite|footcite)\*?(?:\[[^\]]*\])*\{{\s*[^}}]*)\b{esc_from}\b"
        ))
        .unwrap()
    } else {
        Regex::new(&format!(r"(\\(?:label|(?:eq|page|auto|c|C)?ref)\{{){esc_from}(\}})"))
            .unwrap()
    };
    let re_bib = Regex::new(&format!(r"(@[a-zA-Z]+\{{\s*){esc_from}(\s*,)")).unwrap();

    let mut impacts = Vec::new();
    let mut edits = Vec::new();
    let mut affected = Vec::new();
    let mut modified = Vec::new();
    let mut total = 0usize;

    for f in files.iter().filter(|f| f.path.ends_with(".tex") || (kind == "cite" && f.path.ends_with(".bib"))) {
        let abs = root.join(&f.path);
        let Ok(real) = fs::canonicalize(&abs) else { continue };
        if !inside(&root, &real) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&real) else { continue };
        let is_bib = f.path.ends_with(".bib");
        let mut new_lines = Vec::new();
        let first = impacts.len();
        let mut count = 0;
        for (idx, line) in content.lines().enumerate() {
            let bytes = line.as_bytes();
            let mut comment_pos = line.len();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'%' {
                    comment_pos = i;
                    break;
                }
                i += 1;
            }
            let code = &line[..comment_pos];
            let comment = &line[comment_pos..];
            let replaced = if is_bib {
                re_bib.replace_all(code, format!("${{1}}{to}${{2}}")).to_string()
            } else if kind == "cite" {
                re_tex.replace_all(code, format!("${{1}}{to}")).to_string()
            } else {
                re_tex.replace_all(code, format!("${{1}}{to}${{2}}")).to_string()
            };
            if replaced != code {
                count += if is_bib { re_bib.find_iter(code).count() } else { re_tex.find_iter(code).count() };
                impacts.push(json!({ "file": f.path, "line": idx + 1, "before": line.trim(), "after": format!("{replaced}{comment}").trim() }));
            }
            new_lines.push(format!("{replaced}{comment}"));
        }
        if count > 0 {
            total += count;
            affected.push(json!({ "path": f.path, "count": count, "previewLines": &impacts[first..] }));
            modified.push(f.path.clone());
            let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
            let mut joined = new_lines.join(newline);
            if content.ends_with('\n') {
                joined.push_str(newline);
            }
            edits.push((real, joined, content));
        }
    }

    if !dry_run && !edits.is_empty() {
        let _backup = api_snapshots_create(
            State(state.clone()),
            Some(Json(SnapshotCreateReq {
                label: Some(format!("重命名 {from} → {to} 前自动备份")),
                trigger: Some("auto-backup".into()),
            })),
        )
        .await?;
        for (p, text, original) in edits {
            let meta = fs::metadata(&p).map_err(|_| ApiError::conflict("文件已变化"))?;
            if fs::read_to_string(&p).ok().as_ref() != Some(&original) {
                return Err(ApiError::conflict("文件已变化，请检查快照"));
            }
            crate::files::atomic_save(&p, &text, &meta)?;
        }
    }

    Ok(Json(json!({
        "ok": true,
        "dryRun": dry_run,
        "filesAffected": affected,
        "totalReplacements": total,
        "modifiedFiles": if dry_run { Vec::new() } else { modified }
    })))
}

#[derive(Deserialize)]
pub struct FlattenReq {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    #[serde(rename = "stripComments")]
    pub strip_comments: Option<bool>,
}

fn flatten_recursive(
    root: &Path,
    rel: &str,
    visited: &mut HashSet<String>,
    strip_comments: bool,
    included: &mut Vec<String>,
) -> String {
    let clean = normalize_rel_path(rel).unwrap_or_else(|_| rel.to_string());
    if !visited.insert(clean.clone()) {
        return format!("% [跳过循环引用: {clean}]\n");
    }
    let abs = root.join(&clean);
    let Ok(real) = fs::canonicalize(&abs) else {
        return format!("% [找不到文件: {clean}]\n");
    };
    if !inside(root, &real) {
        return String::new();
    }
    let Ok(content) = fs::read_to_string(&real) else {
        return String::new();
    };
    included.push(clean.clone());
    static RE_INP: OnceLock<Regex> = OnceLock::new();
    let re_inp = RE_INP.get_or_init(|| Regex::new(r"^\s*\\(?:input|include)\{([^}]+)\}\s*$").unwrap());
    let mut out = String::new();
    for line in content.lines() {
        if strip_comments && line.trim_start().starts_with('%') && !line.trim_start().starts_with("%!TEX") {
            continue;
        }
        if let Some(cap) = re_inp.captures(line) {
            let target = cap[1].trim();
            let candidate = if target.ends_with(".tex") {
                target.to_string()
            } else {
                format!("{target}.tex")
            };
            out.push_str(&flatten_recursive(
                root,
                &candidate,
                visited,
                strip_comments,
                included,
            ));
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    visited.remove(&clean);
    out
}

pub async fn api_export_flatten(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FlattenReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let root_file = body.root_file.as_deref().unwrap_or("main.tex");
    let mut visited = HashSet::new();
    let mut included = Vec::new();
    let content = flatten_recursive(
        &root,
        root_file,
        &mut visited,
        body.strip_comments.unwrap_or(false),
        &mut included,
    );
    Ok(Json(json!({
        "ok": true,
        "content": content,
        "files": included
    })))
}

#[derive(Deserialize)]
pub struct BundleQuery {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    #[serde(rename = "includePdf")]
    pub include_pdf: Option<String>,
}

pub async fn api_export_bundle(
    State(state): State<Arc<AppState>>,
    Query(q): Query<BundleQuery>,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (files, _) = get_file_index(&state, true).await?;
    let include_pdf = q.include_pdf.as_deref() == Some("1");
    let root_file = q.root_file.unwrap_or_else(|| "main.tex".into());

    let root_for_zip = root.clone();
    let zip_bytes = tokio::task::spawn_blocking(move || -> ApiResult<Vec<u8>> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for f in &files {
                let abs = root_for_zip.join(&f.path);
                let Ok(real) = fs::canonicalize(&abs) else { continue };
                if !inside(&root_for_zip, &real) {
                    continue;
                }
                let Ok(bytes) = fs::read(&real) else { continue };
                zw.start_file(&f.path, opts)
                    .map_err(|_| ApiError::internal("ZIP 打包失败"))?;
                zw.write_all(&bytes)
                    .map_err(|_| ApiError::internal("ZIP 写入失败"))?;
            }
            if include_pdf {
                if let Ok(rel) = normalize_rel_path(&root_file) {
                    let stem = Path::new(&rel)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("main");
                    let pdf_path = crate::compiler::build_dir_for(&root_for_zip, &rel).join(format!("{stem}.pdf"));
                    if let Ok(bytes) = fs::read(&pdf_path) {
                        let _ = zw.start_file(format!("{stem}.pdf"), opts);
                        let _ = zw.write_all(&bytes);
                    }
                }
            }
            zw.finish().map_err(|_| ApiError::internal("ZIP 结束失败"))?;
        }
        Ok(cursor.into_inner())
    })
    .await
    .map_err(|_| ApiError::internal("ZIP 任务失败"))??;

    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("submission");
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/zip".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}-submission.zip\""),
            ),
        ],
        zip_bytes,
    )
        .into_response())
}
