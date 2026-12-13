use axum::{
    extract::Request,
    http::{header, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::Arc,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{oneshot, Mutex, RwLock};

pub const FILE_INDEX_LIMIT: usize = 800;
pub const FILE_INDEX_TTL_MS: u128 = 150;
pub const COMPILE_TIMEOUT_SECS: u64 = 180;
pub const SNIPPET_TIMEOUT_SECS: u64 = 120;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, msg: impl Into<String>) -> Self {
        Self {
            status,
            message: msg.into(),
        }
    }
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, msg)
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, msg)
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, msg)
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, msg)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileItem {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct CachedFileIndex {
    pub at: Instant,
    pub files: Vec<FileItem>,
    pub truncated: bool,
}

pub struct ActiveCompile {
    pub token: String,
    pub cancel_tx: Option<oneshot::Sender<()>>,
    pub child_pid: Arc<std::sync::atomic::AtomicI32>,
}

#[derive(Debug, Clone)]
pub struct CachedRefEntry {
    pub fingerprint: String,
    pub is_bib: bool,
    pub bib_entries: Vec<serde_json::Value>,
    pub tex_summary: Option<crate::analysis::TexSummary>,
}

#[derive(Debug, Clone)]
pub struct CachedSyncTex {
    pub fingerprint: String,
    pub data: Arc<crate::synctex::SyncTexData>,
}

pub struct AppState {
    pub dist_dir: PathBuf,
    pub project_root: RwLock<Option<PathBuf>>,
    pub file_index_cache: RwLock<HashMap<PathBuf, CachedFileIndex>>,
    pub ref_cache: RwLock<HashMap<PathBuf, HashMap<String, CachedRefEntry>>>,
    pub synctex_cache: RwLock<HashMap<PathBuf, CachedSyncTex>>,
    pub build_cache: Mutex<Option<crate::build_cache::BuildCache>>,
    pub save_lock: Mutex<()>,
    pub compile_job: Mutex<Option<ActiveCompile>>,
    pub http_client: reqwest::Client,
}

impl AppState {
    pub fn new(dist_dir: PathBuf) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .user_agent("Yantai-LaTeX-Studio/0.2 (Rust)")
            .timeout(std::time::Duration::from_secs(12))
            .build()
            .expect("http client");
        Arc::new(Self {
            dist_dir,
            project_root: RwLock::new(None),
            file_index_cache: RwLock::new(HashMap::new()),
            ref_cache: RwLock::new(HashMap::new()),
            synctex_cache: RwLock::new(HashMap::new()),
            build_cache: Mutex::new(None),
            save_lock: Mutex::new(()),
            compile_job: Mutex::new(None),
            http_client,
        })
    }

    pub async fn require_root(&self) -> ApiResult<PathBuf> {
        self.project_root
            .read()
            .await
            .clone()
            .ok_or_else(|| ApiError::bad_request("请先打开项目文件夹"))
    }

    pub async fn invalidate_file_index(&self) {
        self.file_index_cache.write().await.clear();
    }
}

pub fn editable_extensions() -> HashSet<&'static str> {
    [".tex", ".bib", ".sty", ".cls", ".bst", ".txt", ".md"]
        .into_iter()
        .collect()
}

pub fn image_extensions() -> HashSet<&'static str> {
    [".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg"]
        .into_iter()
        .collect()
}

pub fn all_extensions() -> HashSet<&'static str> {
    let mut s = editable_extensions();
    s.extend(image_extensions());
    s
}

pub fn ignored_dir_names() -> HashSet<&'static str> {
    ["node_modules", ".git", ".latex-tools", "dist", "target"]
        .into_iter()
        .collect()
}

pub fn inside(root: &Path, candidate: &Path) -> bool {
    let Ok(rel) = candidate.strip_prefix(root) else {
        return false;
    };
    !rel.components().any(|c| matches!(c, Component::ParentDir))
}

pub fn normalize_rel_path(input: &str) -> ApiResult<String> {
    let trimmed = input.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.starts_with('/') {
        return Err(ApiError::bad_request("文件路径无效"));
    }
    let mut parts = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.starts_with('.') {
            return Err(ApiError::bad_request("不能访问隐藏目录或项目外路径"));
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err(ApiError::bad_request("文件路径无效"));
    }
    Ok(parts.join("/"))
}

pub fn resolve_project_file(
    root: &Path,
    raw_rel: &str,
    create: bool,
    allowed_exts: &HashSet<&str>,
) -> ApiResult<(PathBuf, String)> {
    let rel = normalize_rel_path(raw_rel)?;
    let ext = Path::new(&rel)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_lowercase()))
        .unwrap_or_default();
    if !allowed_exts.contains(ext.as_str()) {
        return Err(ApiError::bad_request("不支持的文件类型"));
    }
    let candidate = root.join(&rel);
    if create {
        // Walk up to deepest existing ancestor and verify canonical containment
        let mut ancestor = candidate.parent().unwrap_or(root);
        while !ancestor.exists() {
            ancestor = ancestor
                .parent()
                .ok_or_else(|| ApiError::bad_request("路径无效"))?;
        }
        let real_anc = std::fs::canonicalize(ancestor)
            .map_err(|_| ApiError::bad_request("目标目录无效"))?;
        if !inside(root, &real_anc) {
            return Err(ApiError::bad_request("不能写入项目目录之外"));
        }
        Ok((candidate, rel))
    } else {
        let real = std::fs::canonicalize(&candidate)
            .map_err(|_| ApiError::not_found("文件不存在"))?;
        if !inside(root, &real) {
            return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
        }
        Ok((real, rel))
    }
}

pub fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Security middleware: only allow loopback Host/Origin and block cross-site requests.
pub async fn request_guard(req: Request, next: Next) -> Response {
    if let Some(sfs) = req.headers().get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if sfs.eq_ignore_ascii_case("cross-site") {
            return ApiError::new(StatusCode::FORBIDDEN, "拒绝跨站请求").into_response();
        }
    }
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    let local = host.parse::<axum::http::uri::Authority>().ok().is_some_and(|a| {
        matches!(a.host(), "localhost" | "127.0.0.1") && !host.contains('@')
    });
    if !local {
        return ApiError::new(StatusCode::FORBIDDEN, "仅允许本地访问").into_response();
    }
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        if origin.to_str().ok() != Some(format!("http://{host}").as_str()) {
            return ApiError::new(StatusCode::FORBIDDEN, "拒绝来自外部站点的请求").into_response();
        }
    }
    next.run(req).await
}
