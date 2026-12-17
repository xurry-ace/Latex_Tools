// Shared server state, the error envelope and the path rules every endpoint goes through.
//
// The HTTP contract is the one `server/index.mjs` implements and `test/api.test.mjs` asserts; `npm run test:rust`
// runs that same suite against this server, so behaviour here follows the Node server unless a comment says why.
use axum::{
    body::{Body, Bytes},
    extract::{FromRequest, Request},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{oneshot, Mutex, RwLock};

pub const FILE_INDEX_LIMIT: usize = 800;
pub const FILE_INDEX_TTL_MS: u128 = 150;
pub const JSON_BODY_LIMIT: usize = 5_000_000;
pub const BODY_TIMEOUT: Duration = Duration::from_secs(30);

pub const EDITABLE_EXTENSIONS: &[&str] = &[".tex", ".bib", ".sty", ".cls", ".bst", ".txt", ".md"];
pub const IMAGE_EXTENSIONS: &[&str] = &[".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg"];
pub const TEX_ONLY: &[&str] = &[".tex"];
pub const ALL_EXTENSIONS: &[&str] = &[
    ".tex", ".bib", ".sty", ".cls", ".bst", ".txt", ".md", ".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg",
];

fn env_ms(name: &str, fallback: u64) -> Duration {
    let ms = std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(fallback);
    Duration::from_millis(ms)
}

/// Same names and defaults as the Node server: silence windows (see `run_engine`). The test suite shortens them
/// to watch an engine being killed.
pub fn compile_timeout() -> Duration {
    env_ms("YANTAI_COMPILE_TIMEOUT_MS", 180_000)
}

pub fn snippet_timeout() -> Duration {
    env_ms("YANTAI_SNIPPET_TIMEOUT_MS", 120_000)
}

/// The longest any single run may take, however much it prints (the editor waits this long plus a margin).
pub fn compile_max() -> Duration {
    env_ms("YANTAI_COMPILE_MAX_MS", 900_000)
}

// ─────────────────────────────── errors ───────────────────────────────

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: u16, msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            message: msg.into(),
        }
    }
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(400, msg)
    }
    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(404, msg)
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::new(409, msg)
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(500, msg)
    }
}

/// The browser only gets a sentence it can show: absolute paths and errno names stay in the terminal (§9.2).
impl From<std::io::Error> for ApiError {
    fn from(error: std::io::Error) -> Self {
        use std::io::ErrorKind;
        let (status, message) = match error.kind() {
            ErrorKind::NotFound => (404, "文件不存在或已被移除"),
            ErrorKind::PermissionDenied => (500, "没有权限访问该文件"),
            ErrorKind::AlreadyExists => (409, "文件已存在"),
            _ => match error.raw_os_error() {
                Some(libc::EISDIR) | Some(libc::ENOTDIR) => (500, "路径类型不正确"),
                Some(libc::ENAMETOOLONG) => (500, "文件路径过长"),
                Some(libc::EINVAL) => (500, "路径不合法"),
                Some(libc::EMFILE) => (500, "打开的文件太多，请稍候再试"),
                Some(libc::ELOOP) => (500, "文件夹中存在循环的符号链接"),
                Some(libc::EROFS) => (500, "该文件位于只读磁盘上"),
                _ => (500, "服务器出了点问题，请查看终端日志"),
            },
        };
        if status >= 500 {
            eprintln!("[{status}] {error}");
        }
        ApiError::new(status, message)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub fn reply(status: u16, value: Value) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::OK), Json(value)).into_response()
}

// ─────────────────────────────── request bodies ───────────────────────────────

/// Reads a body with a size cap and a wall clock, like `body()` in the Node server: a half-open upload must not
/// hold its buffers forever, and an oversized one is a 413, never a 400.
pub async fn read_body(body: Body, limit: usize, timeout: Duration) -> ApiResult<Bytes> {
    match tokio::time::timeout(timeout, axum::body::to_bytes(body, limit)).await {
        Err(_) => Err(ApiError::new(408, "请求超时")),
        Ok(Err(error)) => {
            if format!("{error:?} {error}").to_lowercase().contains("length limit") {
                Err(ApiError::new(413, "文件太大"))
            } else {
                Err(ApiError::bad_request("请求已中断"))
            }
        }
        Ok(Ok(bytes)) => Ok(bytes),
    }
}

/// A JSON request body as a plain value. Fields are validated by each handler with the Node server's messages
/// instead of serde's, so `{"kind": 42}` is a 400 with a sentence, not a 422 with a Rust type error.
pub struct ApiJson(pub Value);

impl<S: Send + Sync> FromRequest<S> for ApiJson {
    type Rejection = ApiError;

    async fn from_request(req: Request, _state: &S) -> Result<Self, Self::Rejection> {
        let json_type = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim_start().to_ascii_lowercase().starts_with("application/json"));
        if !json_type {
            return Err(ApiError::new(415, "需要 JSON 请求"));
        }
        let bytes = read_body(req.into_body(), JSON_BODY_LIMIT, BODY_TIMEOUT).await?;
        serde_json::from_slice::<Value>(&bytes)
            .map(ApiJson)
            .map_err(|_| ApiError::bad_request("JSON 格式无效"))
    }
}

/// `jsonBody(req).catch(() => ({}))`: endpoints whose body is optional treat anything unreadable as `{}`.
pub struct LenientJson(pub Value);

impl<S: Send + Sync> FromRequest<S> for LenientJson {
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        Ok(LenientJson(match ApiJson::from_request(req, state).await {
            Ok(ApiJson(value)) if value.is_object() => value,
            _ => Value::Object(Map::new()),
        }))
    }
}

pub fn str_field<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    value.get(name).and_then(Value::as_str)
}

pub fn bool_field(value: &Value, name: &str) -> bool {
    match value.get(name) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Null) | None => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|v| v != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `Number(x)` for a JSON field: numbers and numeric strings, `None` for anything else.
pub fn num_field(value: &Value, name: &str) -> Option<f64> {
    match value.get(name)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

// ─────────────────────────────── state ───────────────────────────────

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

/// The one compile that may run at a time. `id` tells a finishing run whether the slot is still its own.
pub struct ActiveCompile {
    pub id: u64,
    pub token: Option<String>,
    pub pid: i32,
    pub cancelled: bool,
    pub cancel_tx: Option<oneshot::Sender<()>>,
}

#[derive(Debug, Clone)]
pub struct CachedRefEntry {
    pub fingerprint: String,
    pub is_bib: bool,
    pub bib_entries: Vec<Value>,
    pub tex_summary: Option<Arc<crate::analysis::TexSummary>>,
}

pub struct AppState {
    pub dist_dir: PathBuf,
    pub project_root: RwLock<Option<PathBuf>>,
    pub file_index_cache: RwLock<HashMap<PathBuf, CachedFileIndex>>,
    pub ref_cache: RwLock<HashMap<PathBuf, HashMap<String, CachedRefEntry>>>,
    pub synctex_cache: RwLock<Vec<(String, Arc<crate::synctex::SyncTexData>)>>,
    pub build_cache: Mutex<Option<crate::build_cache::BuildCache>>,
    pub save_lock: Mutex<()>,
    /// A plain mutex on purpose: the slot is claimed synchronously and released from `Drop`, where no `.await`
    /// is possible.
    pub compile_job: std::sync::Mutex<Option<ActiveCompile>>,
    pub next_job_id: AtomicU64,
    pub shutting_down: AtomicBool,
    pub http_client: reqwest::Client,
}

impl AppState {
    pub fn new(dist_dir: PathBuf) -> Arc<Self> {
        let http_client = reqwest::Client::builder()
            .user_agent("Yantai-LaTeX-Workbench/1.0")
            .timeout(Duration::from_secs(8))
            .build()
            .expect("http client");
        Arc::new(Self {
            dist_dir,
            project_root: RwLock::new(None),
            file_index_cache: RwLock::new(HashMap::new()),
            ref_cache: RwLock::new(HashMap::new()),
            synctex_cache: RwLock::new(Vec::new()),
            build_cache: Mutex::new(None),
            save_lock: Mutex::new(()),
            compile_job: std::sync::Mutex::new(None),
            next_job_id: AtomicU64::new(1),
            shutting_down: AtomicBool::new(false),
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

    pub async fn current_root(&self) -> Option<PathBuf> {
        self.project_root.read().await.clone()
    }

    pub async fn invalidate_file_index(&self) {
        self.file_index_cache.write().await.clear();
    }

    pub fn compiling(&self) -> bool {
        self.compile_job.lock().map(|g| g.is_some()).unwrap_or(false)
    }

    /// The process group of the running engine, if one is running.
    pub fn engine_pid(&self) -> i32 {
        self.compile_job
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|job| job.pid))
            .unwrap_or(0)
    }
}

// ─────────────────────────────── paths ───────────────────────────────

/// Lexical containment: `candidate` lies under `root` without climbing out through `..`.
pub fn inside(root: &Path, candidate: &Path) -> bool {
    let Ok(rel) = candidate.strip_prefix(root) else {
        return false;
    };
    !rel.components().any(|c| matches!(c, Component::ParentDir))
}

pub fn extension_of(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(idx) if idx > 0 => name[idx..].to_lowercase(),
        _ => String::new(),
    }
}

/// `relativePath()` of the Node server: a project-relative path with forward slashes and no `..`.
pub fn relative_path(input: Option<&Value>) -> ApiResult<String> {
    let Some(raw) = input.and_then(Value::as_str) else {
        return Err(ApiError::bad_request("文件路径无效"));
    };
    if raw.is_empty() || raw.contains('\0') || raw.starts_with('/') || raw.starts_with('\\') {
        return Err(ApiError::bad_request("文件路径无效"));
    }
    let normalized = raw.replace('\\', "/");
    if normalized.split('/').any(|part| part == "..") {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    let parts: Vec<&str> = normalized.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() {
        return Ok(normalized);
    }
    Ok(parts.join("/"))
}

pub fn relative_path_str(input: &str) -> ApiResult<String> {
    relative_path(Some(&Value::String(input.to_string())))
}

/// `projectFile()` of the Node server. Returns the in-project path (not resolved through symlinks) and the
/// relative name; every existing file is checked through `realpath` so a symlink cannot leave the project.
pub fn project_file(root: &Path, input: Option<&Value>, create: bool, extensions: &[&str]) -> ApiResult<(PathBuf, String)> {
    let rel = relative_path(input)?;
    if !extensions.contains(&extension_of(&rel).as_str()) {
        return Err(ApiError::bad_request("不支持这个文件类型"));
    }
    let absolute = root.join(&rel);
    if !inside(root, &absolute) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    if create {
        let mut probe = absolute.parent().map(Path::to_path_buf).unwrap_or_else(|| root.to_path_buf());
        while inside(root, &probe) {
            match std::fs::canonicalize(&probe) {
                Ok(real) => {
                    if !inside(root, &real) {
                        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
                    }
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => match probe.parent() {
                    Some(parent) if parent != probe => probe = parent.to_path_buf(),
                    _ => break,
                },
                Err(error) => return Err(error.into()),
            }
        }
        let parent = absolute.parent().unwrap_or(root);
        std::fs::create_dir_all(parent)?;
        let checked = std::fs::canonicalize(parent)?;
        if !inside(root, &checked) {
            return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
        }
    } else {
        let checked = std::fs::canonicalize(&absolute)?;
        if !inside(root, &checked) {
            return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
        }
        if !std::fs::metadata(&checked)?.is_file() {
            return Err(ApiError::bad_request("这不是文件"));
        }
    }
    Ok((absolute, rel))
}

pub fn project_file_str(root: &Path, input: &str, create: bool, extensions: &[&str]) -> ApiResult<(PathBuf, String)> {
    project_file(root, Some(&Value::String(input.to_string())), create, extensions)
}

/// `.latex-tools`, `.latex-tools/build` and every build id must be real directories: a symlinked build root
/// would point the engine's output, the clean endpoint and the PDF reader at files outside the project.
pub fn ensure_plain_directory(root: &Path, directory: &Path) -> ApiResult<PathBuf> {
    let meta = match std::fs::symlink_metadata(directory) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(directory)?;
            std::fs::symlink_metadata(directory)?
        }
        Err(error) => return Err(error.into()),
    };
    if meta.file_type().is_symlink() {
        return Err(ApiError::bad_request(".latex-tools 目录不能是符号链接"));
    }
    if !meta.is_dir() {
        return Err(ApiError::bad_request(".latex-tools 不是文件夹"));
    }
    let real = std::fs::canonicalize(directory)?;
    if !inside(root, &real) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    Ok(real)
}

pub fn safe_build_subdir(root: &Path, name: &str) -> ApiResult<PathBuf> {
    let dot = root.join(".latex-tools");
    let build = dot.join("build");
    ensure_plain_directory(root, &dot)?;
    ensure_plain_directory(root, &build)?;
    ensure_plain_directory(root, &build.join(name))
}

/// A read-only view of a build directory: never creates anything, refuses a symlinked build root.
pub fn build_subdir_for_read(root: &Path, name: &str) -> ApiResult<PathBuf> {
    let dot = root.join(".latex-tools");
    let build = dot.join("build");
    for probe in [&dot, &build] {
        let meta = match std::fs::symlink_metadata(probe) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(ApiError::not_found("还没有编译生成物"))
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
    let real = std::fs::canonicalize(build.join(name))?;
    if !inside(root, &real) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    Ok(real)
}

/// One build directory per root file, named like the Node server's: the first 12 hex digits of SHA-256(rel).
pub fn build_id(rel: &str) -> String {
    let digest = Sha256::digest(rel.as_bytes());
    hex::encode(digest)[..12].to_string()
}

pub fn stem_of(rel: &str) -> String {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    name.strip_suffix(".tex").unwrap_or(name).to_string()
}

pub fn normalize_reference_name(name: &str) -> Option<String> {
    let value = name.trim().replace('\\', "/");
    let value = value.strip_prefix("./").unwrap_or(&value).to_string();
    if value.is_empty() || value.starts_with('/') || value.contains('\0') || value.contains(' ') {
        return None;
    }
    Some(value)
}

/// TeX names files inconsistently (`sections/bad` and `main.tex` are the same kind of name), so names are
/// resolved against the real project listing instead of trusting the text.
pub fn resolve_project_path(name: &str, known: &[String]) -> Option<String> {
    let normalized = normalize_reference_name(name)?;
    if known.contains(&normalized) {
        return Some(normalized);
    }
    let with_ext = format!("{normalized}.tex");
    if let Some(found) = known.iter().find(|k| **k == with_ext) {
        return Some(found.clone());
    }
    if normalized.contains('/') || normalized.contains('.') {
        return None;
    }
    let matches: Vec<&String> = known
        .iter()
        .filter(|file| {
            let base = file.rsplit('/').next().unwrap_or(file);
            let stem = match base.rfind('.') {
                Some(i) if i > 0 => &base[..i],
                _ => base,
            };
            stem == normalized
        })
        .collect();
    if matches.len() == 1 {
        Some(matches[0].clone())
    } else {
        None
    }
}

/// POSIX-style `path.posix.normalize` for project-relative names (no leading slash expected).
pub fn posix_normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|p| *p != "..") {
                    parts.pop();
                } else {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

pub fn posix_dirname(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".into(),
        Some(idx) => path[..idx].to_string(),
        None => ".".into(),
    }
}

// ─────────────────────────────── time ───────────────────────────────

pub fn mtime_ms(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn mtime_ns(meta: &std::fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `${mtimeNs}-${size}`: nanosecond mtime plus size, the fingerprint both servers use for build outputs.
pub fn fingerprint(meta: &std::fs::Metadata) -> String {
    format!("{}-{}", mtime_ns(meta), meta.len())
}

pub fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

pub fn round1(value: f64) -> f64 {
    js_round(value * 10.0) as f64 / 10.0
}
