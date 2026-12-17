// Project folder, file tree, file CRUD, project trash, uploads, assets and starter templates.
use crate::{http, state::*, templates};
use axum::{
    body::Body,
    extract::{Query, State},
    http::{HeaderMap, Method},
    response::Response,
};
use rand::RngCore;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

// ─────────────────────────────── file index ───────────────────────────────

pub fn scan_files_sync(root: &Path) -> (Vec<FileItem>, bool) {
    fn walk(root: &Path, dir: &Path, depth: usize) -> Vec<FileItem> {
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
            let name = name.to_string_lossy();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            if kind.is_dir() {
                subdirs.push(path);
            } else if kind.is_file() {
                let ext = extension_of(&name);
                let editable = EDITABLE_EXTENSIONS.contains(&ext.as_str());
                if !editable && !IMAGE_EXTENSIONS.contains(&ext.as_str()) {
                    continue;
                }
                if let Ok(rel) = path.strip_prefix(root) {
                    files.push(FileItem {
                        path: rel.to_string_lossy().replace('\\', "/"),
                        kind: if editable { "text" } else { "image" }.into(),
                    });
                }
            }
        }
        let nested: Vec<Vec<FileItem>> = subdirs.par_iter().map(|sub| walk(root, sub, depth + 1)).collect();
        for mut batch in nested {
            files.append(&mut batch);
        }
        files
    }
    let mut all = walk(root, root, 0);
    all.sort_by(|a, b| a.path.cmp(&b.path));
    let truncated = all.len() > FILE_INDEX_LIMIT;
    all.truncate(FILE_INDEX_LIMIT);
    (all, truncated)
}

/// One walk serves `/api/references`, `/api/search`, compiles and SyncTeX for 150 ms; writes invalidate it.
pub async fn get_file_index(state: &AppState, root: &Path, fresh: bool) -> ApiResult<(Vec<FileItem>, bool)> {
    if !fresh {
        if let Some(hit) = state.file_index_cache.read().await.get(root) {
            if hit.at.elapsed().as_millis() < FILE_INDEX_TTL_MS {
                return Ok((hit.files.clone(), hit.truncated));
            }
        }
    }
    let scan_root = root.to_path_buf();
    let (files, truncated) = tokio::task::spawn_blocking(move || scan_files_sync(&scan_root))
        .await
        .map_err(|_| ApiError::internal("文件扫描任务异常"))?;
    state.file_index_cache.write().await.insert(
        root.to_path_buf(),
        CachedFileIndex { at: Instant::now(), files: files.clone(), truncated },
    );
    Ok((files, truncated))
}

pub async fn file_paths(state: &AppState, root: &Path) -> Vec<String> {
    get_file_index(state, root, false)
        .await
        .map(|(files, _)| files.into_iter().map(|f| f.path).collect())
        .unwrap_or_default()
}

async fn list_files_value(state: &AppState, root: &Path) -> ApiResult<Value> {
    let (files, _) = get_file_index(state, root, true).await?;
    Ok(json!(files))
}

// ─────────────────────────────── status & project ───────────────────────────────

pub async fn api_health(State(state): State<Arc<AppState>>) -> Response {
    let root = state.current_root().await.map(|p| p.to_string_lossy().to_string());
    reply(200, json!({ "ok": true, "projectRoot": root, "compiling": state.compiling(), "engine": "tectonic", "server": "rust" }))
}

pub async fn api_status(State(state): State<Arc<AppState>>) -> Response {
    let root = state.current_root().await.map(|p| p.to_string_lossy().to_string());
    reply(200, json!({ "projectRoot": root, "engine": "tectonic" }))
}

fn open_project_root(candidate: &str) -> ApiResult<PathBuf> {
    let real = match fs::canonicalize(candidate) {
        Ok(real) => real,
        Err(error) => {
            return Err(match error.kind() {
                std::io::ErrorKind::NotFound => ApiError::bad_request("路径不存在或无法访问"),
                std::io::ErrorKind::PermissionDenied => ApiError::bad_request("没有权限访问该文件夹"),
                _ if error.raw_os_error() == Some(libc::ENOTDIR) => ApiError::bad_request("路径不存在或无法访问"),
                _ => error.into(),
            })
        }
    };
    if !fs::metadata(&real)?.is_dir() {
        return Err(ApiError::bad_request("这不是文件夹"));
    }
    Ok(real)
}

async fn open_project(state: &AppState, candidate: &str) -> ApiResult<Response> {
    let real = open_project_root(candidate)?;
    state.invalidate_file_index().await;
    *state.project_root.write().await = Some(real.clone());
    let (files, truncated) = get_file_index(state, &real, true).await?;
    Ok(reply(200, json!({ "projectRoot": real.to_string_lossy(), "files": files, "truncated": truncated })))
}

pub async fn api_project_open(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let raw = str_field(&input, "path").unwrap_or("");
    if raw.trim().is_empty() {
        return Err(ApiError::bad_request("请输入文件夹路径"));
    }
    let candidate = match raw.strip_prefix("~/") {
        Some(rest) => std::env::var("HOME").map(|home| format!("{home}/{rest}")).unwrap_or_else(|_| raw.to_string()),
        None => raw.to_string(),
    };
    open_project(&state, &candidate).await
}

pub async fn api_project_choose(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    if !cfg!(target_os = "macos") {
        return Err(ApiError::bad_request("文件夹选择器仅支持 macOS，请输入路径"));
    }
    let out = tokio::process::Command::new("osascript")
        .args(["-e", "POSIX path of (choose folder with prompt \"选择 LaTeX 项目文件夹\")"])
        .output()
        .await
        .map_err(|_| ApiError::internal("无法打开系统文件夹选择器"))?;
    let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || chosen.is_empty() {
        return Err(ApiError::bad_request("未选择文件夹"));
    }
    open_project(&state, &chosen).await
}

pub async fn reveal_in_finder(path: &Path, select: bool) {
    if cfg!(target_os = "macos") {
        let mut cmd = tokio::process::Command::new("open");
        if select {
            cmd.arg("-R");
        }
        let _ = cmd.arg(path).status().await;
    }
}

pub async fn api_project_reveal(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    if !cfg!(target_os = "macos") {
        return Err(ApiError::bad_request("仅支持在 macOS Finder 中打开"));
    }
    reveal_in_finder(&root, false).await;
    Ok(reply(200, json!({ "ok": true })))
}

pub async fn api_tree(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (files, truncated) = get_file_index(&state, &root, true).await?;
    // The browser has to say「仅显示前 800 个文件」instead of quietly showing a short tree.
    let truncated = truncated || files.len() >= FILE_INDEX_LIMIT;
    Ok(reply(200, json!({ "projectRoot": root.to_string_lossy(), "files": files, "truncated": truncated })))
}

// ─────────────────────────────── files ───────────────────────────────

#[derive(Deserialize)]
pub struct FileQuery {
    pub path: Option<String>,
}

fn query_path(q: &FileQuery) -> Option<Value> {
    q.path.clone().map(Value::String)
}

pub async fn api_file_get(State(state): State<Arc<AppState>>, Query(q): Query<FileQuery>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (abs, rel) = project_file(&root, query_path(&q).as_ref(), false, EDITABLE_EXTENSIONS)?;
    let meta = fs::metadata(&abs)?;
    if meta.len() > 5_000_000 {
        return Err(ApiError::new(413, "文本文件过大"));
    }
    let content = fs::read_to_string(&abs).map_err(|error| {
        if error.kind() == std::io::ErrorKind::InvalidData {
            ApiError::bad_request("文件不是 UTF-8 编码，请先转换为 UTF-8 再打开")
        } else {
            error.into()
        }
    })?;
    Ok(reply(200, json!({ "path": rel, "content": content, "mtimeMs": mtime_ms(&meta) })))
}

/// Writes a sibling temp file, fsyncs it and renames it over the original only if the original is still the
/// file that was read: a write, flush or version check that fails leaves the original intact.
pub(crate) fn atomic_save(path: &Path, content: &str, meta: &fs::Metadata) -> ApiResult<()> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    if meta.permissions().readonly() {
        return Err(ApiError::new(500, "没有权限访问该文件"));
    }
    let tmp = path.with_file_name(format!(".yantai-{:032x}.tmp", rand::random::<u128>()));
    let mut file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&tmp)?;
    let result = (|| {
        file.write_all(content.as_bytes())?;
        file.set_permissions(fs::Permissions::from_mode(meta.mode() & 0o777))?;
        file.sync_all()?;
        let now = fs::metadata(path)?;
        if now.ino() != meta.ino() || now.modified().ok() != meta.modified().ok() || now.len() != meta.len() {
            return Err(ApiError::conflict("保存期间文件已变化，请重新载入"));
        }
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub async fn api_file_put(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let _save = state.save_lock.lock().await;
    let root = state.require_root().await?;
    let (abs, rel) = project_file(&root, input.get("path"), false, EDITABLE_EXTENSIONS)?;
    let Some(content) = str_field(&input, "content") else {
        return Err(ApiError::bad_request("文件内容无效"));
    };
    let force = bool_field(&input, "force");
    let client_mtime = input.get("mtimeMs").and_then(Value::as_f64);
    // An omitted `mtimeMs` used to skip the external-edit check, which is exactly what a second editor relies on.
    if !force && client_mtime.is_none() {
        return Err(ApiError::bad_request("请先重新载入文件再保存"));
    }
    let meta = fs::metadata(&abs)?;
    if !force && client_mtime.is_some_and(|m| (m - mtime_ms(&meta)).abs() > 1.0) {
        return Err(ApiError::conflict("文件已在其他程序中修改，请先重新打开再决定如何处理"));
    }
    if let Some(expected) = input.get("expectedRoot").filter(|v| !v.is_null()) {
        if expected.as_str() != Some(root.to_string_lossy().as_ref()) {
            return Err(ApiError::conflict("项目已切换，请重新预览"));
        }
    }
    let target = fs::canonicalize(&abs)?;
    if !inside(&root, &target) {
        return Err(ApiError::bad_request("文件超出项目范围"));
    }
    if let Some(expected) = input.get("expectedContent").filter(|v| !v.is_null()) {
        if fs::read_to_string(&target).ok().as_deref() != expected.as_str() {
            return Err(ApiError::conflict("文件内容已变化，请重新预览"));
        }
    }
    atomic_save(&target, content, &meta)?;
    state.invalidate_file_index().await;
    Ok(reply(200, json!({ "path": rel, "mtimeMs": mtime_ms(&fs::metadata(&abs)?) })))
}

pub async fn api_file_post(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (abs, rel) = project_file(&root, input.get("path"), true, EDITABLE_EXTENSIONS)?;
    let Some(content) = str_field(&input, "content") else {
        return Err(ApiError::bad_request("文件内容无效"));
    };
    // `create_new` refuses an existing name, a dangling symlink included.
    let mut file = OpenOptions::new().write(true).create_new(true).open(&abs)?;
    file.write_all(content.as_bytes())?;
    state.invalidate_file_index().await;
    Ok(reply(201, json!({ "path": rel, "mtimeMs": mtime_ms(&fs::metadata(&abs)?) })))
}

fn trash_dir(root: &Path, create: bool) -> ApiResult<Option<PathBuf>> {
    let dir = root.join(".latex-tools").join("trash");
    if create {
        fs::create_dir_all(&dir)?;
    }
    let Ok(real) = fs::canonicalize(&dir) else {
        return Ok(None);
    };
    if !inside(root, &real) {
        return if create { Err(ApiError::bad_request("回收站路径非法")) } else { Ok(None) };
    }
    Ok(Some(real))
}

fn ensure_not_compiling(state: &AppState, message: &str) -> ApiResult<()> {
    if state.compiling() {
        return Err(ApiError::conflict(message));
    }
    Ok(())
}

pub async fn api_file_delete(
    State(state): State<Arc<AppState>>,
    Query(q): Query<FileQuery>,
    LenientJson(input): LenientJson,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    ensure_not_compiling(&state, "编译正在进行，请稍候再删除文件")?;
    let target = query_path(&q).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).or_else(|| input.get("path").cloned());
    let (abs, rel) = project_file(&root, target.as_ref(), false, ALL_EXTENSIONS)?;
    let lmeta = fs::symlink_metadata(&abs)?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(ApiError::bad_request("不能删除符号链接或非普通文件"));
    }
    let real_trash = trash_dir(&root, true)?.ok_or_else(|| ApiError::bad_request("回收站路径非法"))?;
    let mut rnd = [0u8; 4];
    rand::rng().fill_bytes(&mut rnd);
    let trash_id = format!("{}-{}", now_ms(), hex::encode(rnd));
    fs::rename(&abs, real_trash.join(format!("{trash_id}.data")))?;
    fs::write(real_trash.join(format!("{trash_id}.json")), json!({ "rel": rel, "deletedAt": now_ms() }).to_string())?;
    // The project trash keeps the 50 most recent deletions.
    if let Ok(entries) = fs::read_dir(&real_trash) {
        let mut metas: Vec<String> = entries
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".json"))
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
    let files = list_files_value(&state, &root).await?;
    Ok(reply(200, json!({ "ok": true, "path": rel, "trashId": trash_id, "trashed": true, "files": files })))
}

fn valid_trash_id(id: &str) -> bool {
    let Some((ms, hexpart)) = id.split_once('-') else { return false };
    !ms.is_empty()
        && ms.bytes().all(|b| b.is_ascii_digit())
        && hexpart.len() == 8
        && hexpart.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub async fn api_trash_list(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let Some(real_trash) = trash_dir(&root, false)? else {
        return Ok(reply(200, json!({ "items": [] })));
    };
    let mut items: Vec<Value> = Vec::new();
    for entry in fs::read_dir(&real_trash).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(trash_id) = name.strip_suffix(".json") else { continue };
        if !valid_trash_id(trash_id) {
            continue;
        }
        let Ok(st) = fs::metadata(real_trash.join(format!("{trash_id}.data"))) else { continue };
        if !st.is_file() {
            continue;
        }
        let Some(meta) = fs::read_to_string(entry.path()).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else {
            continue;
        };
        let deleted_at = meta.get("deletedAt").and_then(Value::as_f64).unwrap_or_else(|| mtime_ms(&st));
        items.push(json!({ "trashId": trash_id, "path": meta.get("rel"), "deletedAt": deleted_at, "size": st.len() }));
    }
    items.sort_by(|a, b| {
        let key = |v: &Value| v.get("deletedAt").and_then(Value::as_f64).unwrap_or(0.0);
        key(b).partial_cmp(&key(a)).unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(reply(200, json!({ "items": items })))
}

pub async fn api_trash_empty(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    ensure_not_compiling(&state, "编译正在进行，请稍候再清空回收站")?;
    if let Some(real_trash) = trash_dir(&root, false)? {
        for entry in fs::read_dir(&real_trash).into_iter().flatten().flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(reply(200, json!({ "ok": true, "items": [] })))
}

pub async fn api_trash_restore(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    ensure_not_compiling(&state, "编译正在进行，请稍候再恢复文件")?;
    let trash_id = str_field(&input, "trashId").filter(|id| valid_trash_id(id)).ok_or_else(|| ApiError::bad_request("回收站记录无效"))?;
    let real_trash = trash_dir(&root, false)?.ok_or_else(|| ApiError::not_found("回收站为空"))?;
    let meta_path = real_trash.join(format!("{trash_id}.json"));
    let data_path = real_trash.join(format!("{trash_id}.data"));
    let raw = fs::read_to_string(&meta_path).map_err(|_| ApiError::not_found("找不到该回收站记录"))?;
    let meta: Value = serde_json::from_str(&raw).map_err(|_| ApiError::not_found("找不到该回收站记录"))?;
    let (dest, rel) = project_file(&root, meta.get("rel"), true, ALL_EXTENSIONS)?;
    if fs::symlink_metadata(&dest).is_ok() {
        return Err(ApiError::conflict(format!("{rel} 已存在，无法直接恢复")));
    }
    fs::rename(&data_path, &dest)?;
    let _ = fs::remove_file(&meta_path);
    state.invalidate_file_index().await;
    let files = list_files_value(&state, &root).await?;
    Ok(reply(200, json!({ "ok": true, "path": rel, "files": files })))
}

pub async fn api_file_rename(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    use std::os::unix::fs::MetadataExt;
    let root = state.require_root().await?;
    ensure_not_compiling(&state, "编译正在进行，请稍候再重命名文件")?;
    let (from_abs, from_rel) = project_file(&root, input.get("from"), false, ALL_EXTENSIONS)?;
    let src = fs::symlink_metadata(&from_abs)?;
    if src.file_type().is_symlink() || !src.is_file() {
        return Err(ApiError::bad_request("不能重命名符号链接或非普通文件"));
    }
    let same_category = if EDITABLE_EXTENSIONS.contains(&extension_of(&from_rel).as_str()) {
        EDITABLE_EXTENSIONS
    } else {
        IMAGE_EXTENSIONS
    };
    let (to_abs, to_rel) = project_file(&root, input.get("to"), true, same_category)?;
    if from_rel == to_rel {
        let files = list_files_value(&state, &root).await?;
        return Ok(reply(200, json!({ "ok": true, "from": from_rel, "to": to_rel, "unchanged": true, "files": files })));
    }
    // On a case-insensitive volume `Main.tex → main.tex` finds "itself" at the target: only a different file
    // counts as a collision.
    if let Ok(dst) = fs::symlink_metadata(&to_abs) {
        if dst.dev() != src.dev() || dst.ino() != src.ino() {
            return Err(ApiError::conflict("目标文件已存在，请换一个名称"));
        }
    }
    fs::rename(&from_abs, &to_abs)?;
    if let Some(map) = state.ref_cache.write().await.get_mut(&root) {
        map.remove(&from_rel);
        map.remove(&to_rel);
    }
    state.invalidate_file_index().await;
    let files = list_files_value(&state, &root).await?;
    Ok(reply(200, json!({ "ok": true, "from": from_rel, "to": to_rel, "files": files })))
}

pub async fn api_file_reveal(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (abs, _) = project_file(&root, input.get("path"), false, ALL_EXTENSIONS)?;
    if !cfg!(target_os = "macos") {
        return Err(ApiError::bad_request("仅支持在 macOS Finder 中定位"));
    }
    reveal_in_finder(&abs, true).await;
    Ok(reply(200, json!({ "ok": true })))
}

// ─────────────────────────────── uploads & assets ───────────────────────────────

#[derive(Deserialize)]
pub struct UploadQuery {
    pub filename: Option<String>,
}

fn sanitize_stem(stem: &str) -> String {
    let cleaned: String = stem
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .take(80)
        .collect();
    if cleaned.is_empty() {
        "image".into()
    } else {
        cleaned
    }
}

pub async fn api_upload(State(state): State<Arc<AppState>>, Query(q): Query<UploadQuery>, body: Body) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let raw = q.filename.unwrap_or_default();
    let name = raw.rsplit(['/', '\\']).next().unwrap_or("").to_string();
    let ext = extension_of(&name);
    if name.is_empty() || !IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(ApiError::bad_request("请选择 PNG、JPG、PDF、EPS 或 SVG 图片"));
    }
    let data = read_body(body, 20_000_000, std::time::Duration::from_secs(120)).await?;
    if data.is_empty() {
        return Err(ApiError::bad_request("图片为空"));
    }
    let folder = root.join("figures");
    fs::create_dir_all(&folder)?;
    let real_folder = fs::canonicalize(&folder)?;
    if !inside(&root, &real_folder) {
        return Err(ApiError::bad_request("不能写入项目目录之外"));
    }
    let stem = sanitize_stem(&name[..name.len() - ext.len()]);
    let mut index = 2;
    let mut target = folder.join(format!("{stem}{ext}"));
    while fs::symlink_metadata(&target).is_ok() && index < 1000 {
        target = folder.join(format!("{stem}-{index}{ext}"));
        index += 1;
    }
    let mut file = OpenOptions::new().write(true).create_new(true).open(&target)?;
    file.write_all(&data)?;
    state.invalidate_file_index().await;
    let rel = target.strip_prefix(&root).unwrap_or(&target).to_string_lossy().replace('\\', "/");
    Ok(reply(201, json!({ "path": rel })))
}

pub async fn api_asset(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
    Query(q): Query<FileQuery>,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (abs, _) = project_file(&root, query_path(&q).as_ref(), false, IMAGE_EXTENSIONS)?;
    let mime = match extension_of(&abs.to_string_lossy()).as_str() {
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".svg" => "image/svg+xml",
        ".pdf" => "application/pdf",
        ".eps" => "application/postscript",
        _ => "application/octet-stream",
    };
    http::send_file(&method, &headers, &abs, http::SendOptions { content_type: mime, disposition: None, max_bytes: Some(25_000_000) }).await
}

// ─────────────────────────────── templates ───────────────────────────────

fn escape_prose(text: &str) -> String {
    let normalized = text.trim().replace("\r\n", "\n").replace('\r', "\n");
    let mut out = String::with_capacity(normalized.len() + 16);
    for ch in normalized.chars() {
        match ch {
            '\\' => out.push_str("\\textbackslash{}"),
            '~' => out.push_str("\\textasciitilde{}"),
            '^' => out.push_str("\\textasciicircum{}"),
            '{' | '}' | '%' | '$' | '&' | '_' | '#' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The first-paper form accepts ordinary prose; special characters are replaced in one pass so the commands we
/// emit are never re-escaped or read as user markup.
fn first_paper_files(root: &Path, input: &Value) -> ApiResult<Vec<(String, String)>> {
    if str_field(input, "projectRoot") != Some(root.to_string_lossy().as_ref()) {
        return Err(ApiError::conflict("当前文件夹已切换，请重新选择论文的保存位置。"));
    }
    let title = input.get("title").and_then(Value::as_str);
    let author = match input.get("author") {
        None | Some(Value::Null) => Some(""),
        Some(v) => v.as_str(),
    };
    let paragraph = input.get("paragraph").and_then(Value::as_str);
    let utf16_len = |s: &str| s.encode_utf16().count();
    let Some(title) = title.filter(|t| !t.trim().is_empty() && utf16_len(t) <= 160) else {
        return Err(ApiError::bad_request("请输入 1 到 160 个字符的论文题目。"));
    };
    let Some(author) = author.filter(|a| utf16_len(a) <= 100) else {
        return Err(ApiError::bad_request("作者姓名最多可填 100 个字符。"));
    };
    let Some(paragraph) = paragraph.filter(|p| !p.trim().is_empty() && utf16_len(p) <= 20000) else {
        return Err(ApiError::bad_request("请填写正文，最多可填 20000 个字符。"));
    };
    let control = |c: char| matches!(c as u32, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f | 0x7f);
    if title.chars().chain(author.chars()).chain(paragraph.chars()).any(control) {
        return Err(ApiError::bad_request("文字中有无法排版的控制字符，请粘贴为纯文本。"));
    }
    let tex = format!(
        "\\documentclass[UTF8,a4paper,12pt]{{ctexart}}\n\\usepackage{{amsmath,amssymb,graphicx,booktabs}}\n\\usepackage{{hyperref}}\n\\title{{{}}}\n\\author{{{}}}\n\\date{{}}\n\n\\begin{{document}}\n\\maketitle\n\n\\section{{引言}}\n% 在下方接着写。段落之间空一行，新增章节可以点上方的“章节”。\n{}\n\\end{{document}}\n",
        escape_prose(&collapse_whitespace(title)),
        escape_prose(&collapse_whitespace(author)),
        escape_prose(paragraph)
    );
    Ok(vec![("main.tex".into(), tex)])
}

pub async fn api_template(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let kind = input.get("kind").and_then(Value::as_str);
    let files: Vec<(String, String)> = match kind {
        Some("first-paper") => first_paper_files(&root, &input)?,
        Some(name) => templates::files(name)
            .ok_or_else(|| ApiError::bad_request("未知模板"))?
            .into_iter()
            .map(|(n, c)| (n.to_string(), c.to_string()))
            .collect(),
        None => return Err(ApiError::bad_request("未知模板")),
    };
    // Every name is checked before the first write: two template files never land as a half-written pair.
    for (name, _) in &files {
        if fs::symlink_metadata(root.join(name)).is_ok() {
            return Err(ApiError::conflict(format!("{name} 已存在，模板不会覆盖文件")));
        }
    }
    let mut written = 0usize;
    for (name, content) in &files {
        let target = root.join(name);
        if let Some(dir) = target.parent().filter(|d| *d != root) {
            fs::create_dir_all(dir)?;
            if !inside(&root, &fs::canonicalize(dir)?) {
                return Err(ApiError::bad_request("模板文件路径非法"));
            }
        }
        let mut file = OpenOptions::new().write(true).create_new(true).open(&target).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                ApiError::conflict("模板文件已存在，不会覆盖")
            } else {
                error.into()
            }
        })?;
        file.write_all(content.as_bytes())?;
        written += 1;
    }
    state.invalidate_file_index().await;
    let files = list_files_value(&state, &root).await?;
    Ok(reply(201, json!({ "files": files, "main": "main.tex", "written": written })))
}
