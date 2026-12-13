use crate::state::*;
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rand::RngCore;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Instant,
};

pub fn scan_files_sync(root: &Path) -> (Vec<FileItem>, bool) {
    let editable = editable_extensions();
    let images = image_extensions();
    let ignored = ignored_dir_names();

    fn walk(
        root: &Path,
        dir: &Path,
        depth: usize,
        editable: &std::collections::HashSet<&'static str>,
        images: &std::collections::HashSet<&'static str>,
        ignored: &std::collections::HashSet<&'static str>,
    ) -> Vec<FileItem> {
        if depth > 8 {
            return Vec::new();
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return Vec::new();
        };
        let mut files = Vec::new();
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with('.') || ignored.contains(name_str.as_ref()) {
                continue;
            }
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                subdirs.push(path);
            } else if ft.is_file() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| format!(".{}", e.to_lowercase()))
                    .unwrap_or_default();
                if editable.contains(ext.as_str()) || images.contains(ext.as_str()) {
                    if let Ok(rel) = path.strip_prefix(root) {
                        let rel_str = rel.to_string_lossy().replace('\\', "/");
                        files.push(FileItem {
                            path: rel_str,
                            kind: if editable.contains(ext.as_str()) {
                                "text".into()
                            } else {
                                "image".into()
                            },
                        });
                    }
                }
            }
        }
        if !subdirs.is_empty() {
            let nested: Vec<Vec<FileItem>> = subdirs
                .par_iter()
                .map(|sub| walk(root, sub, depth + 1, editable, images, ignored))
                .collect();
            for mut batch in nested {
                files.append(&mut batch);
            }
        }
        files
    }

    let mut all = walk(root, root, 0, &editable, &images, &ignored);
    all.sort_by(|a, b| a.path.cmp(&b.path));
    let truncated = all.len() > FILE_INDEX_LIMIT;
    if truncated {
        all.truncate(FILE_INDEX_LIMIT);
    }
    (all, truncated)
}

pub async fn get_file_index(state: &AppState, fresh: bool) -> ApiResult<(Vec<FileItem>, bool)> {
    let root = state.require_root().await?;
    if !fresh {
        let cache = state.file_index_cache.read().await;
        if let Some(hit) = cache.get(&root) {
            if hit.at.elapsed().as_millis() < FILE_INDEX_TTL_MS {
                return Ok((hit.files.clone(), hit.truncated));
            }
        }
    }
    let root_clone = root.clone();
    let (files, truncated) =
        tokio::task::spawn_blocking(move || scan_files_sync(&root_clone))
            .await
            .map_err(|_| ApiError::internal("文件扫描任务异常"))?;
    state.file_index_cache.write().await.insert(
        root,
        CachedFileIndex {
            at: Instant::now(),
            files: files.clone(),
            truncated,
        },
    );
    Ok((files, truncated))
}

pub async fn api_health(State(state): State<Arc<AppState>>) -> Json<Value> {
    let root = state
        .project_root
        .read()
        .await
        .as_ref()
        .map(|p| p.to_string_lossy().to_string());
    let compiling = state.compile_job.lock().await.is_some();
    Json(json!({ "ok": true, "projectRoot": root, "compiling": compiling, "engine": "rust" }))
}

pub async fn api_status(State(state): State<Arc<AppState>>) -> Json<Value> {
    let root = state
        .project_root
        .read()
        .await
        .as_ref()
        .map(|p| p.to_string_lossy().to_string());
    let compiling = state.compile_job.lock().await.is_some();
    Json(json!({ "projectRoot": root, "compiling": compiling }))
}

#[derive(Deserialize)]
pub struct OpenProjectReq {
    pub path: Option<String>,
}

pub async fn open_project_path(state: &AppState, raw: &str) -> ApiResult<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("请提供有效的项目文件夹路径"));
    }
    let real = fs::canonicalize(trimmed).map_err(|_| ApiError::bad_request("文件夹不存在或无法访问"))?;
    let meta = fs::metadata(&real).map_err(|_| ApiError::bad_request("无法读取文件夹信息"))?;
    if !meta.is_dir() {
        return Err(ApiError::bad_request("所选路径不是文件夹"));
    }
    *state.project_root.write().await = Some(real.clone());
    state.invalidate_file_index().await;
    let (files, truncated) = get_file_index(state, true).await?;
    Ok(json!({
        "projectRoot": real.to_string_lossy().to_string(),
        "files": files,
        "truncated": truncated
    }))
}

pub async fn api_project_open(
    State(state): State<Arc<AppState>>,
    Json(body): Json<OpenProjectReq>,
) -> ApiResult<Json<Value>> {
    let p = body.path.as_deref().unwrap_or("");
    Ok(Json(open_project_path(&state, p).await?))
}

pub async fn api_project_choose(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let out = tokio::process::Command::new("osascript")
        .args([
            "-e",
            "POSIX path of (choose folder with prompt \"选择 LaTeX 项目文件夹\")",
        ])
        .output()
        .await
        .map_err(|_| ApiError::internal("无法打开系统文件夹选择器"))?;
    if !out.status.success() {
        return Ok(Json(json!({ "cancelled": true })));
    }
    let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if chosen.is_empty() {
        return Ok(Json(json!({ "cancelled": true })));
    }
    Ok(Json(open_project_path(&state, &chosen).await?))
}

pub async fn api_project_reveal(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let _ = tokio::process::Command::new("open").arg(&root).status().await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn api_tree(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let (files, truncated) = get_file_index(&state, true).await?;
    Ok(Json(json!({
        "projectRoot": root.to_string_lossy().to_string(),
        "files": files,
        "truncated": truncated
    })))
}

#[derive(Deserialize)]
pub struct FileQuery {
    pub path: Option<String>,
}

pub async fn api_file_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FileQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let raw = q.path.as_deref().unwrap_or("");
    let (abs, rel) = resolve_project_file(&root, raw, false, &editable_extensions())?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("文件不存在"))?;
    if meta.len() > 5_000_000 {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "文本文件过大"));
    }
    let content = fs::read_to_string(&abs).map_err(|_| ApiError::bad_request("无法读取文本文件"))?;
    Ok(Json(json!({
        "path": rel,
        "content": content,
        "mtimeMs": mtime_ms(&meta)
    })))
}

#[derive(Deserialize)]
pub struct FilePutReq {
    pub path: Option<String>,
    pub content: Option<String>,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms_client: Option<f64>,
    pub force: Option<bool>,
    #[serde(rename = "expectedContent")]
    pub expected_content: Option<String>,
    #[serde(rename = "expectedRoot")]
    pub expected_root: Option<PathBuf>,
}

// Keep the original intact if a write, flush or version check fails.
pub(crate) fn atomic_save(path: &Path, content: &str, meta: &fs::Metadata) -> ApiResult<()> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    if meta.permissions().readonly() {
        return Err(ApiError::bad_request("文件为只读"));
    }
    let tmp = path.with_file_name(format!(".yantai-{:032x}.tmp", rand::random::<u128>()));
    let mut file = OpenOptions::new().create_new(true).write(true).mode(0o600)
        .open(&tmp).map_err(|_| ApiError::internal("无法创建临时文件"))?;
    let result = (|| {
        file.write_all(content.as_bytes())
            .and_then(|_| file.set_permissions(meta.permissions()))
            .and_then(|_| file.sync_all())
            .map_err(|_| ApiError::internal("写入临时文件失败"))?;
        let now = fs::metadata(path).map_err(|_| ApiError::conflict("原文件已移动"))?;
        if now.ino() != meta.ino() || now.modified().ok() != meta.modified().ok() || now.len() != meta.len() {
            return Err(ApiError::conflict("保存期间文件已变化，请重新载入"));
        }
        fs::rename(&tmp, path).map_err(|_| ApiError::internal("替换原文件失败"))
    })();
    if result.is_err() { let _ = fs::remove_file(tmp); }
    result
}

pub async fn api_file_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FilePutReq>,
) -> ApiResult<Json<Value>> {
    let _save = state.save_lock.lock().await;
    let root = state.require_root().await?;
    if body.expected_root.as_ref().is_some_and(|expected| expected != &root) {
        return Err(ApiError::conflict("项目已切换，请重新预览"));
    }
    let raw = body.path.as_deref().unwrap_or("");
    let content = body
        .content
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("文件内容无效"))?;
    let (abs, rel) = resolve_project_file(&root, raw, false, &editable_extensions())?;
    let force = body.force.unwrap_or(false);
    if !force && body.mtime_ms_client.is_none() {
        return Err(ApiError::bad_request("请先重新载入文件再保存"));
    }
    let meta = fs::metadata(&abs).map_err(|_| ApiError::not_found("文件不存在"))?;
    let disk_mtime = mtime_ms(&meta);
    if !force {
        if let Some(cm) = body.mtime_ms_client {
            if (cm - disk_mtime).abs() > 1.0 {
                return Err(ApiError::conflict(
                    "文件已在其他程序中修改，请先重新打开再决定如何处理",
                ));
            }
        }
    }
    if let Some(expected) = body.expected_content {
        if fs::read_to_string(&abs).ok().as_ref() != Some(&expected) {
            return Err(ApiError::conflict("文件内容已变化，请重新预览"));
        }
    }
    atomic_save(&abs, content, &meta)?;
    let new_meta = fs::metadata(&abs).map_err(|_| ApiError::internal("读取文件状态失败"))?;
    state.invalidate_file_index().await;
    Ok(Json(json!({
        "path": rel,
        "mtimeMs": mtime_ms(&new_meta)
    })))
}

#[derive(Deserialize)]
pub struct FilePostReq {
    pub path: Option<String>,
    pub content: Option<String>,
}

pub async fn api_file_post(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FilePostReq>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let root = state.require_root().await?;
    let raw = body.path.as_deref().unwrap_or("");
    let content = body
        .content
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("文件内容无效"))?;
    let (abs, rel) = resolve_project_file(&root, raw, true, &editable_extensions())?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|_| ApiError::internal("无法创建子目录"))?;
    }
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&abs)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                ApiError::conflict("文件已存在")
            } else {
                ApiError::internal("创建文件失败")
            }
        })?;
    f.write_all(content.as_bytes())
        .map_err(|_| ApiError::internal("写入新文件失败"))?;
    let meta = fs::metadata(&abs).map_err(|_| ApiError::internal("读取状态失败"))?;
    state.invalidate_file_index().await;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "path": rel, "mtimeMs": mtime_ms(&meta) })),
    ))
}

pub async fn api_file_delete(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FileQuery>,
    body: Option<Json<FileQuery>>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再删除文件"));
    }
    let raw = q
        .path
        .or_else(|| body.and_then(|b| b.0.path))
        .unwrap_or_default();
    let rel = normalize_rel_path(&raw)?;
    let candidate = root.join(&rel);
    let lmeta = fs::symlink_metadata(&candidate).map_err(|_| ApiError::not_found("文件不存在"))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(ApiError::bad_request("不能删除符号链接或非普通文件"));
    }
    let (abs, rel) = resolve_project_file(&root, &rel, false, &all_extensions())?;
    let trash_dir = root.join(".latex-tools").join("trash");
    fs::create_dir_all(&trash_dir).map_err(|_| ApiError::internal("无法创建项目回收站"))?;
    let real_trash = fs::canonicalize(&trash_dir).map_err(|_| ApiError::bad_request("回收站路径非法"))?;
    if !inside(&root, &real_trash) {
        return Err(ApiError::bad_request("回收站路径非法"));
    }
    let mut rnd = [0u8; 4];
    rand::rng().fill_bytes(&mut rnd);
    let trash_id = format!("{}-{}", now_ms(), hex::encode(rnd));
    fs::rename(&abs, real_trash.join(format!("{trash_id}.data")))
        .map_err(|_| ApiError::internal("移入回收站失败"))?;
    let meta_json = json!({ "rel": rel, "deletedAt": now_ms() });
    let _ = fs::write(
        real_trash.join(format!("{trash_id}.json")),
        meta_json.to_string(),
    );
    // Cap trash at 50 newest entries
    if let Ok(entries) = fs::read_dir(&real_trash) {
        let mut metas: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                if n.ends_with(".json") { Some(n) } else { None }
            })
            .collect();
        metas.sort();
        if metas.len() > 50 {
            for old in &metas[..metas.len() - 50] {
                let id = old.trim_end_matches(".json");
                let _ = fs::remove_file(real_trash.join(old));
                let _ = fs::remove_file(real_trash.join(format!("{id}.data")));
            }
        }
    }
    if let Some(map) = state.ref_cache.write().await.get_mut(&root) {
        map.remove(&rel);
    }
    state.invalidate_file_index().await;
    let (files, _) = get_file_index(&state, true).await?;
    Ok(Json(json!({
        "ok": true,
        "path": rel,
        "trashId": trash_id,
        "trashed": true,
        "files": files
    })))
}

pub async fn api_trash_list(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let trash_dir = root.join(".latex-tools").join("trash");
    let Ok(real_trash) = fs::canonicalize(&trash_dir) else {
        return Ok(Json(json!({ "items": [] })));
    };
    if !inside(&root, &real_trash) {
        return Ok(Json(json!({ "items": [] })));
    }
    let mut items: Vec<Value> = Vec::new();
    if let Ok(entries) = fs::read_dir(&real_trash) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let trash_id = name.trim_end_matches(".json").to_string();
            let data_path = real_trash.join(format!("{trash_id}.data"));
            let Ok(st) = fs::metadata(&data_path) else { continue };
            if !st.is_file() {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(e.path()) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    if let Some(rel) = v.get("rel").and_then(|r| r.as_str()) {
                        items.push(json!({
                            "trashId": trash_id,
                            "path": rel,
                            "deletedAt": v.get("deletedAt").and_then(|d| d.as_u64()).unwrap_or(0),
                            "size": st.len()
                        }));
                    }
                }
            }
        }
    }
    items.sort_by(|a, b| {
        b.get("deletedAt")
            .and_then(|v| v.as_u64())
            .cmp(&a.get("deletedAt").and_then(|v| v.as_u64()))
    });
    Ok(Json(json!({ "items": items })))
}

pub async fn api_trash_empty(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再清空回收站"));
    }
    let trash_dir = root.join(".latex-tools").join("trash");
    if let Ok(real_trash) = fs::canonicalize(&trash_dir) {
        if inside(&root, &real_trash) {
            if let Ok(entries) = fs::read_dir(&real_trash) {
                for e in entries.flatten() {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
    }
    Ok(Json(json!({ "ok": true, "items": [] })))
}

#[derive(Deserialize)]
pub struct RestoreTrashReq {
    #[serde(rename = "trashId")]
    pub trash_id: Option<String>,
}

pub async fn api_trash_restore(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RestoreTrashReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再恢复文件"));
    }
    let trash_id = body.trash_id.unwrap_or_default();
    static RE_TRASH_ID: OnceLock<regex::Regex> = OnceLock::new();
    let valid_id = RE_TRASH_ID.get_or_init(|| regex::Regex::new(r"^[0-9]+-[a-f0-9]{8}$").unwrap());
    if !valid_id.is_match(&trash_id) {
        return Err(ApiError::bad_request("回收站记录无效"));
    }
    let trash_dir = root.join(".latex-tools").join("trash");
    let real_trash =
        fs::canonicalize(&trash_dir).map_err(|_| ApiError::not_found("回收站为空"))?;
    if !inside(&root, &real_trash) {
        return Err(ApiError::not_found("回收站为空"));
    }
    let meta_path = real_trash.join(format!("{trash_id}.json"));
    let data_path = real_trash.join(format!("{trash_id}.data"));
    let raw = fs::read_to_string(&meta_path).map_err(|_| ApiError::not_found("找不到该回收站记录"))?;
    let meta: Value =
        serde_json::from_str(&raw).map_err(|_| ApiError::not_found("回收站记录已损坏"))?;
    let rel_str = meta
        .get("rel")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::bad_request("回收站路径无效"))?;
    let (dest_abs, rel) = resolve_project_file(&root, rel_str, true, &all_extensions())?;
    if dest_abs.exists() {
        return Err(ApiError::conflict(format!("{rel} 已存在，无法直接恢复")));
    }
    if let Some(parent) = dest_abs.parent() {
        fs::create_dir_all(parent).map_err(|_| ApiError::internal("无法创建恢复目录"))?;
    }
    fs::rename(&data_path, &dest_abs).map_err(|_| ApiError::internal("恢复文件失败"))?;
    let _ = fs::remove_file(&meta_path);
    state.invalidate_file_index().await;
    let (files, _) = get_file_index(&state, true).await?;
    Ok(Json(json!({ "ok": true, "path": rel, "files": files })))
}

#[derive(Deserialize)]
pub struct RenameFileReq {
    pub from: Option<String>,
    pub to: Option<String>,
}

pub async fn api_file_rename(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RenameFileReq>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再重命名文件"));
    }
    let from_raw = body.from.as_deref().unwrap_or("");
    let to_raw = body.to.as_deref().unwrap_or("");
    let from_rel_norm = normalize_rel_path(from_raw)?;
    let from_cand = root.join(&from_rel_norm);
    let lmeta = fs::symlink_metadata(&from_cand).map_err(|_| ApiError::not_found("源文件不存在"))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(ApiError::bad_request("不能重命名符号链接或非普通文件"));
    }
    let (from_abs, from_rel) = resolve_project_file(&root, &from_rel_norm, false, &all_extensions())?;
    let from_ext = Path::new(&from_rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default();
    let allowed = if editable_extensions().contains(from_ext.as_str()) {
        editable_extensions()
    } else {
        image_extensions()
    };
    let (to_abs, to_rel) = resolve_project_file(&root, to_raw, true, &allowed)?;
    if to_abs.exists() {
        return Err(ApiError::conflict("目标文件已存在"));
    }
    if let Some(parent) = to_abs.parent() {
        fs::create_dir_all(parent).map_err(|_| ApiError::internal("无法创建目标目录"))?;
    }
    fs::rename(&from_abs, &to_abs).map_err(|_| ApiError::internal("重命名文件失败"))?;
    if let Some(map) = state.ref_cache.write().await.get_mut(&root) {
        map.remove(&from_rel);
    }
    state.invalidate_file_index().await;
    let (files, _) = get_file_index(&state, true).await?;
    Ok(Json(json!({
        "ok": true,
        "from": from_rel,
        "to": to_rel,
        "files": files
    })))
}

pub async fn api_file_reveal(
    State(state): State<Arc<AppState>>,
    Json(body): Json<FileQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let raw = body.path.as_deref().unwrap_or("");
    let (abs, _) = resolve_project_file(&root, raw, false, &all_extensions())?;
    let _ = tokio::process::Command::new("open")
        .args(["-R", abs.to_string_lossy().as_ref()])
        .status()
        .await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct UploadQuery {
    pub filename: Option<String>,
}

pub async fn api_upload(
    State(state): State<Arc<AppState>>,
    Query(q): Query<UploadQuery>,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let root = state.require_root().await?;
    let raw_name = q.filename.unwrap_or_default();
    let base = Path::new(&raw_name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let ext = Path::new(&base)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default();
    if base.is_empty() || !image_extensions().contains(ext.as_str()) {
        return Err(ApiError::bad_request(
            "请选择 PNG、JPG、PDF、EPS 或 SVG 图片",
        ));
    }
    if body.is_empty() {
        return Err(ApiError::bad_request("图片为空"));
    }
    if body.len() > 20_000_000 {
        return Err(ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "图片文件过大"));
    }
    let figures = root.join("figures");
    fs::create_dir_all(&figures).map_err(|_| ApiError::internal("无法创建 figures 目录"))?;
    let real_fig = fs::canonicalize(&figures).map_err(|_| ApiError::bad_request("路径非法"))?;
    if !inside(&root, &real_fig) {
        return Err(ApiError::bad_request("不能写入项目目录之外"));
    }
    let stem = Path::new(&base)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let mut target = real_fig.join(&base);
    let mut idx = 2usize;
    while target.exists() {
        target = real_fig.join(format!("{stem}-{idx}{ext}"));
        idx += 1;
    }
    fs::write(&target, &body).map_err(|_| ApiError::internal("保存图片失败"))?;
    let rel = target
        .strip_prefix(&root)
        .unwrap_or(&target)
        .to_string_lossy()
        .replace('\\', "/");
    state.invalidate_file_index().await;
    let (files, _) = get_file_index(&state, true).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "path": rel, "files": files })),
    ))
}

pub async fn api_asset(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FileQuery>,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let raw = q.path.as_deref().unwrap_or("");
    let (abs, _) = resolve_project_file(&root, raw, false, &image_extensions())?;
    let data = fs::read(&abs).map_err(|_| ApiError::not_found("图片不存在"))?;
    let mime = mime_guess::from_path(&abs)
        .first_or_octet_stream()
        .to_string();
    Ok((
        [(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "no-store".into())],
        data,
    )
        .into_response())
}

fn escape_latex_prose(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str(r"\textbackslash{}"),
            '{' => out.push_str(r"\{"),
            '}' => out.push_str(r"\}"),
            '%' => out.push_str(r"\%"),
            '$' => out.push_str(r"\$"),
            '&' => out.push_str(r"\&"),
            '#' => out.push_str(r"\#"),
            '_' => out.push_str(r"\_"),
            '^' => out.push_str(r"\textasciicircum{}"),
            '~' => out.push_str(r"\textasciitilde{}"),
            _ => out.push(ch),
        }
    }
    out
}

fn template_files(kind: &str) -> Option<Vec<(&'static str, &'static str)>> {
    match kind {
        "chinese" => Some(vec![
            (
                "main.tex",
                r#"\documentclass[UTF8,a4paper,12pt]{ctexart}
\usepackage{amsmath,amssymb,graphicx,booktabs}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue]{hyperref}
\title{论文题目}
\author{作者姓名}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
在这里撰写摘要。
\end{abstract}

\tableofcontents

\section{引言}\label{sec:intro}
在这里开始写作。公式、图片和参考文献可以通过右侧工具插入。

\section{方法}

\section{结果与讨论}

\section{结论}

% 添加引用后，取消下面两行的注释。
% \bibliographystyle{plain}
% \bibliography{references}
\end{document}
"#,
            ),
            (
                "references.bib",
                "% 在这里添加 BibTeX 文献条目，例如 @article{key, ...}\n",
            ),
        ]),
        "english" => Some(vec![
            (
                "main.tex",
                r#"\documentclass[a4paper,11pt]{article}
\usepackage{amsmath,amssymb,graphicx,booktabs}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue]{hyperref}
\title{Paper Title}
\author{Your Name}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
Write your abstract here.
\end{abstract}

\tableofcontents

\section{Introduction}\label{sec:intro}
Start writing here.

\section{Methods}

\section{Results and Discussion}

\section{Conclusion}

% Uncomment these lines after adding citations.
% \bibliographystyle{plain}
% \bibliography{references}
\end{document}
"#,
            ),
            (
                "references.bib",
                "% Add BibTeX entries here, e.g. @article{key, ...}\n",
            ),
        ]),
        "tutorial" => Some(vec![
            (
                "main.tex",
                r#"% 欢迎使用「砚台 · LaTeX 写作台」交互式新手练习论文！
\documentclass[UTF8,a4paper,12pt]{ctexart}
\usepackage{amsmath,amssymb,graphicx,booktabs}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue]{hyperref}

\title{砚台新手练习论文：零基础 3 分钟体验 LaTeX 排版}
\author{你的名字}
\date{\today}

\begin{document}
\maketitle

\begin{abstract}
这是一份可以直接编译的中文练习论文。段落之间只要空一行，就会自动另起一段。
\end{abstract}

\tableofcontents

\section{快速体验正文与交叉引用}\label{sec:intro}
在正文里，你可以用 \textbf{加粗}、\emph{斜体} 以及行内公式 $E = mc^2$。写百分比要写成 20\%。
你可以随时引用公式~\eqref{eq:demo}、表~\ref{tab:results} 以及文献~\cite{vaswani2017}。

\section{数学公式}\label{sec:math}
\begin{equation}
  \text{Attention}(Q, K, V) = \text{softmax}\!\left(\frac{Q K^\top}{\sqrt{d_k}}\right) V
  \label{eq:demo}
\end{equation}

\section{学术三线表}\label{sec:table}
\begin{table}[htbp]
  \centering
  \caption{不同写作方式的核心体验对比}\label{tab:results}
  \begin{tabular}{lcc}
    \toprule
    功能项 & 手动排版 & 砚台 LaTeX \\
    \midrule
    公式与图表自动编号 & 容易错乱 & 全自动同步 \\
    Excel 数据转三线表 & 逐格调整 & 粘贴一键转换 \\
    \bottomrule
  \end{tabular}
\end{table}

\bibliographystyle{plain}
\bibliography{references}
\end{document}
"#,
            ),
            (
                "references.bib",
                r#"@inproceedings{vaswani2017,
  title     = {Attention Is All You Need},
  author    = {Vaswani, Ashish and Shazeer, Noam},
  booktitle = {NeurIPS},
  year      = {2017}
}
"#,
            ),
        ]),
        "thesis" => Some(vec![
            (
                "main.tex",
                r#"\documentclass[UTF8,a4paper,12pt]{ctexart}
\usepackage{amsmath,amssymb,graphicx,booktabs,geometry}
\geometry{left=2.5cm,right=2.5cm,top=2.5cm,bottom=2.5cm}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue,urlcolor=blue]{hyperref}

\title{面向学术研究的模块化毕业论文模板}
\author{作者姓名}
\date{\today}

\begin{document}
\maketitle
\begin{abstract}
本文采用多文件模块化结构组织毕业论文，位于 \texttt{sections/} 目录。
\end{abstract}
\tableofcontents
\newpage
\input{sections/intro}
\input{sections/method}
\input{sections/experiments}
\input{sections/conclusion}
\bibliographystyle{plain}
\bibliography{references}
\end{document}
"#,
            ),
            (
                "sections/intro.tex",
                "\\section{引言}\\label{sec:intro}\n\n针对现有研究的不足~\\cite{vaswani2017}，核心模型见第~\\ref{sec:method} 节。\n",
            ),
            (
                "sections/method.tex",
                "\\section{研究方法}\\label{sec:method}\n\n\\begin{equation}\n  \\min_{\\theta} \\; \\mathcal{L}(\\theta) + \\lambda \\|\\theta\\|_2^2\n  \\label{eq:objective}\n\\end{equation}\n\n公式~\\eqref{eq:objective} 给出了本文的核心目标函数。\n",
            ),
            (
                "sections/experiments.tex",
                "\\section{实验设计与结果分析}\\label{sec:experiments}\n\n\\begin{table}[htbp]\n  \\centering\n  \\caption{实验对比}\\label{tab:exp}\n  \\begin{tabular}{lcc}\n    \\toprule\n    方法 & 准确率 (\\%) & 耗时 (ms) \\\\\n    \\midrule\n    基线 & 84.2 & 18.4 \\\\\n    \\textbf{本文} & \\textbf{93.5} & \\textbf{12.8} \\\\\n    \\bottomrule\n  \\end{tabular}\n\\end{table}\n",
            ),
            (
                "sections/conclusion.tex",
                "\\section{结论与展望}\\label{sec:conclusion}\n\n总结主要工作与未来方向。\n",
            ),
            (
                "references.bib",
                "@inproceedings{vaswani2017,\n  title     = {Attention Is All You Need},\n  author    = {Vaswani, Ashish and Shazeer, Noam},\n  booktitle = {NeurIPS},\n  year      = {2017}\n}\n",
            ),
        ]),
        "beamer" => Some(vec![(
            "main.tex",
            r#"\documentclass[UTF8,aspectratio=169]{ctexbeamer}
\usetheme{Madrid}
\usecolortheme{seagull}
\usepackage{amsmath,amssymb,booktabs,graphicx}

\title[学术汇报]{研究进展汇报与答辩演示}
\author{汇报人姓名}
\date{\today}

\begin{document}
\begin{frame}\titlepage\end{frame}
\begin{frame}{汇报提纲}\tableofcontents\end{frame}
\section{研究背景}
\begin{frame}{研究背景与核心问题}
  \begin{itemize}
    \item \textbf{背景痛点}：传统方法在复杂场景下泛化受限。
    \item \textbf{本文贡献}：提出高效建模框架。
  \end{itemize}
\end{frame}
\end{document}
"#,
        )]),
        _ => None,
    }
}

#[derive(Deserialize)]
pub struct TemplateReq {
    pub kind: Option<String>,
    #[serde(rename = "projectRoot")]
    pub project_root: Option<String>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub paragraph: Option<String>,
}

pub async fn api_template(
    State(state): State<Arc<AppState>>,
    Json(body): Json<TemplateReq>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let root = state.require_root().await?;
    let kind = body.kind.as_deref().unwrap_or("");
    let owned_files: HashMap<String, String> = if kind == "first-paper" {
        if let Some(req_root) = body.project_root.as_deref() {
            if PathBuf::from(req_root) != root {
                return Err(ApiError::conflict(
                    "当前文件夹已切换，请重新选择论文的保存位置。",
                ));
            }
        }
        let title = body.title.as_deref().unwrap_or("").trim();
        let paragraph = body.paragraph.as_deref().unwrap_or("").trim();
        if title.is_empty() || paragraph.is_empty() {
            return Err(ApiError::bad_request("请填写论文题目和第一段正文。"));
        }
        let author = body.author.as_deref().unwrap_or("").trim();
        let author_line = if author.is_empty() {
            String::new()
        } else {
            format!("\\author{{{}}}\n", escape_latex_prose(author))
        };
        let tex = format!(
            "\\documentclass[UTF8,a4paper,12pt]{{ctexart}}\n\\usepackage{{amsmath,amssymb,graphicx,booktabs}}\n\\title{{{}}}\n{}\\date{{\\today}}\n\n\\begin{{document}}\n\\maketitle\n\n{}\n\\end{{document}}\n",
            escape_latex_prose(title),
            author_line,
            escape_latex_prose(paragraph)
        );
        HashMap::from([("main.tex".to_string(), tex)])
    } else if let Some(list) = template_files(kind) {
        list.into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    } else {
        return Err(ApiError::bad_request("未知模板"));
    };

    for name in owned_files.keys() {
        if root.join(name).exists() {
            return Err(ApiError::conflict(format!(
                "{name} 已存在，模板不会覆盖文件"
            )));
        }
    }
    let mut written = 0usize;
    for (name, content) in &owned_files {
        let target = root.join(name);
        if let Some(parent) = target.parent() {
            if parent != root {
                fs::create_dir_all(parent).map_err(|_| ApiError::internal("创建模板子目录失败"))?;
                let real_p = fs::canonicalize(parent)
                    .map_err(|_| ApiError::bad_request("模板文件路径非法"))?;
                if !inside(&root, &real_p) {
                    return Err(ApiError::bad_request("模板文件路径非法"));
                }
            }
        }
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    ApiError::conflict("模板文件已存在，不会覆盖")
                } else {
                    ApiError::internal("写入模板文件失败")
                }
            })?;
        f.write_all(content.as_bytes())
            .map_err(|_| ApiError::internal("写入模板文件失败"))?;
        written += 1;
    }
    state.invalidate_file_index().await;
    let (files, _) = get_file_index(&state, true).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "files": files, "main": "main.tex", "written": written })),
    ))
}
