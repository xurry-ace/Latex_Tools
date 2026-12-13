use crate::build_cache;
use crate::state::*;
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::SeekFrom,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicI32, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::oneshot;

pub fn build_dir_for(root: &Path, rel: &str) -> PathBuf {
    let sub = Path::new(rel)
        .parent()
        .map(|p| p.to_string_lossy().replace('/', "__"))
        .unwrap_or_default();
    let base = root.join(".latex-tools").join("build");
    if sub.is_empty() {
        base
    } else {
        base.join(sub)
    }
}

fn find_tectonic_binary() -> String {
    if let Ok(p) = std::env::var("TECTONIC_BIN") {
        if !p.trim().is_empty() {
            return p;
        }
    }
    let candidates = [
        "/opt/homebrew/bin/tectonic",
        "/usr/local/bin/tectonic",
    ];
    for c in candidates {
        if Path::new(c).exists() {
            return c.to_string();
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let cached = PathBuf::from(&home)
            .join(".cache/codex-runtimes/codex-primary-runtime/dependencies/native/tectonic/tectonic");
        if cached.exists() {
            return cached.to_string_lossy().to_string();
        }
    }
    "tectonic".to_string()
}

pub fn kill_process_group(pid: i32) {
    if pid <= 0 {
        return;
    }
    unsafe {
        libc::killpg(pid, libc::SIGTERM);
    }
    let pid_copy = pid;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(600));
        unsafe {
            libc::killpg(pid_copy, libc::SIGKILL);
        }
    });
}

fn fingerprint_of(dir: &Path, name: &str) -> Option<(String, f64, u64)> {
    let p = dir.join(name);
    let lmeta = fs::symlink_metadata(&p).ok()?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return None;
    }
    let ms = mtime_ms(&lmeta);
    let sz = lmeta.len();
    Some((format!("{ms:.3}-{sz}"), ms, sz))
}

fn parse_diagnostics(output: &str, fallback_file: &str) -> Vec<Value> {
    static RE_TEX: OnceLock<Regex> = OnceLock::new();
    static RE_BANG: OnceLock<Regex> = OnceLock::new();
    static RE_LINE: OnceLock<Regex> = OnceLock::new();
    let re_tex = RE_TEX.get_or_init(|| Regex::new(r"(?m)^(?:(?:error|warning):\s*)?([^:\n]+\.tex):(\d+):\s*(.+)$").unwrap());
    let re_bang = RE_BANG.get_or_init(|| Regex::new(r"(?m)^!\s*(.+)$").unwrap());
    let re_line = RE_LINE.get_or_init(|| Regex::new(r"l\.(\d+)\b").unwrap());
    let mut out = Vec::new();

    for cap in re_tex.captures_iter(output) {
        let file = cap.get(1).map(|m| m.as_str().trim()).unwrap_or(fallback_file);
        let line = cap
            .get(2)
            .and_then(|m| m.as_str().parse::<usize>().ok())
            .unwrap_or(1);
        let msg = cap.get(3).map(|m| m.as_str().trim()).unwrap_or("");
        if !msg.is_empty() {
            out.push(json!({
                "kind": "error",
                "file": file.trim_start_matches("./"),
                "line": line,
                "message": msg
            }));
        }
        if out.len() >= 100 {
            break;
        }
    }
    if out.is_empty() {
        for cap in re_bang.captures_iter(output) {
            let msg = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            let after = &output[cap.get(0).unwrap().end()..];
            let line = re_line
                .captures(after)
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse::<usize>().ok())
                .unwrap_or(1);
            out.push(json!({
                "kind": "error",
                "file": fallback_file,
                "line": line,
                "message": msg
            }));
            if out.len() >= 100 {
                break;
            }
        }
    }
    out
}

#[derive(Deserialize)]
pub struct CompileReq {
    #[serde(default, rename = "allowReuse")]
    pub allow_reuse: bool,
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    pub token: Option<String>,
}

#[derive(Deserialize)]
pub struct SnippetReq {
    pub source: Option<String>,
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    #[serde(rename = "editorFile")]
    pub editor_file: Option<String>,
    #[serde(rename = "fromLine")]
    pub from_line: Option<usize>,
    #[serde(rename = "bodyStart")]
    pub body_start: Option<usize>,
    pub token: Option<String>,
}

#[derive(Deserialize)]
pub struct CancelReq {
    pub token: Option<String>,
}

async fn run_tectonic(
    state: &Arc<AppState>,
    cwd: &Path,
    outdir: &Path,
    tex_path: &Path,
    extra_search_dir: Option<&Path>,
    token: String,
    timeout_secs: u64,
) -> ApiResult<(bool, bool, String, u64)> {
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    let child_pid = Arc::new(AtomicI32::new(0));
    {
        let mut guard = state.compile_job.lock().await;
        if guard.is_some() {
            return Err(ApiError::conflict("已有编译任务正在进行，请稍候"));
        }
        *guard = Some(ActiveCompile {
            token: token.clone(),
            cancel_tx: Some(cancel_tx),
            child_pid: child_pid.clone(),
        });
    }

    let started = Instant::now();
    let tectonic = find_tectonic_binary();
    let mut cmd = std::process::Command::new(&tectonic);
    cmd.args(["-X", "compile", "--synctex", "--keep-logs", "--print"]);
    cmd.arg("-Z").arg(format!("search-path={}", cwd.display()));
    if let Some(extra) = extra_search_dir {
        cmd.arg("-Z").arg(format!("search-path={}", extra.display()));
    }
    cmd.arg("--outdir").arg(outdir).arg(tex_path);
    cmd.current_dir(cwd);
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }

    let mut tokio_cmd = tokio::process::Command::from(cmd);
    let spawn_res = tokio_cmd.spawn();
    let child = match spawn_res {
        Ok(c) => c,
        Err(e) => {
            *state.compile_job.lock().await = None;
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                format!("无法启动 Tectonic 编译器（{e}），请确认已安装 Tectonic"),
            ));
        }
    };
    if let Some(pid) = child.id() {
        child_pid.store(pid as i32, Ordering::SeqCst);
    }

    let mut cancelled = false;
    let output_res = tokio::select! {
        res = child.wait_with_output() => Some(res),
        _ = &mut cancel_rx => {
            cancelled = true;
            kill_process_group(child_pid.load(Ordering::SeqCst));
            None
        }
        _ = tokio::time::sleep(Duration::from_secs(timeout_secs)) => {
            kill_process_group(child_pid.load(Ordering::SeqCst));
            *state.compile_job.lock().await = None;
            return Err(ApiError::new(StatusCode::GATEWAY_TIMEOUT, "编译超时，已自动终止 TeX 进程"));
        }
    };

    *state.compile_job.lock().await = None;
    let duration_ms = started.elapsed().as_millis() as u64;
    if cancelled {
        return Ok((false, true, String::new(), duration_ms));
    }
    let out = output_res
        .unwrap()
        .map_err(|_| ApiError::internal("等待编译进程失败"))?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Ok((out.status.success(), false, combined, duration_ms))
}

pub async fn api_compile(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CompileReq>,
) -> ApiResult<Json<Value>> {
    let mut cache = state.build_cache.try_lock()
        .map_err(|_| ApiError::conflict("已有编译或清理任务，请稍候"))?;
    let root = state.require_root().await?;
    let raw_root = body.root_file.as_deref().unwrap_or("");
    let tex_only = [".tex"].into_iter().collect();
    let (abs_tex, rel_tex) = resolve_project_file(&root, raw_root, false, &tex_only)?;
    let outdir = build_dir_for(&root, &rel_tex);
    fs::create_dir_all(&outdir).map_err(|_| ApiError::internal("无法创建编译输出目录"))?;
    let stem = Path::new(&rel_tex)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("main");
    let inputs = build_cache::inputs(root.clone(), abs_tex.clone()).await;
    if body.allow_reuse {
        if let (Some(key), Some(hit)) = (&inputs, cache.as_ref()) {
            if *key == hit.inputs && build_cache::outputs(&outdir, stem).as_ref() == Some(&hit.outputs) {
                let mut result = hit.result.clone();
                result["cached"] = json!(true);
                result["durationMs"] = json!(0);
                return Ok(Json(result));
            }
        }
    }
    *cache = None;
    let _ = fs::remove_file(outdir.join(format!("{stem}.synctex.gz")));

    let token = body
        .token
        .unwrap_or_else(|| format!("rust-{}", now_ms()));
    let extra = abs_tex.parent().filter(|p| *p != root.as_path());
    let (ok, cancelled, output, duration_ms) = run_tectonic(
        &state,
        &root,
        &outdir,
        &abs_tex,
        extra,
        token,
        COMPILE_TIMEOUT_SECS,
    )
    .await?;

    if cancelled {
        return Ok(Json(json!({
            "ok": false,
            "cancelled": true,
            "durationMs": duration_ms,
            "diagnostics": [],
            "pdfAvailable": false,
            "pdfFresh": false,
            "pdfStale": false,
            "output": ""
        })));
    }

    let after = fingerprint_of(&outdir, &format!("{stem}.pdf"));
    let synctex_ok = fingerprint_of(&outdir, &format!("{stem}.synctex.gz")).is_some();
    let pdf_available = after.is_some();
    let pdf_fresh = ok && pdf_available;
    let pdf_stale = pdf_available && !pdf_fresh;
    let mut diagnostics = if ok { Vec::new() } else { parse_diagnostics(&output, &rel_tex) };
    let source = fs::read_to_string(&abs_tex).unwrap_or_default();
    let lines: Vec<_> = source.lines().collect();
    for d in &mut diagnostics {
        if d["file"] == abs_tex.to_string_lossy().as_ref() { d["file"] = json!(rel_tex); }
        if d["file"] == rel_tex && d["message"].as_str().is_some_and(|m| m.contains("Undefined control sequence")) {
            let line = d["line"].as_u64().unwrap_or(1).saturating_sub(1) as usize;
            if let Some(text) = lines.get(line) {
                d["message"] = json!(format!("Undefined control sequence ({})", text.trim()));
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    let warning_line = Regex::new(r"(?:lines? |\.tex:)(\d+)").unwrap();
    for line in output.lines().filter(|s| s.contains("Overfull") || s.contains("Underfull")) {
        let Some(loc) = warning_line.captures(line) else { continue; };
        let number = loc[1].parse::<usize>().unwrap_or(1);
        let kind = if line.contains("Overfull") { "内容超出版心" } else { "行距或字距过松" };
        if seen.insert((number, kind)) {
            diagnostics.push(json!({ "file": rel_tex, "line": number, "kind": "warning", "message": format!("{kind} · {line}") }));
        }
    }
    let total = diagnostics.len();
    diagnostics.truncate(100);
    let pdf_url = if pdf_available {
        Some(format!(
            "/api/pdf?rootFile={}&t={}",
            urlencoding::encode(&rel_tex),
            now_ms()
        ))
    } else {
        None
    };

    let result = json!({
        "cached": false,
        "ok": ok,
        "cancelled": false,
        "durationMs": duration_ms,
        "diagnostics": diagnostics,
        "diagnosticsTotal": total,
        "diagnosticsTruncated": total > 100,
        "pdfAvailable": pdf_available,
        "pdfFresh": pdf_fresh,
        "pdfStale": pdf_stale,
        "pdfFingerprint": after.map(|x| x.0),
        "pdfUrl": pdf_url,
        "synctexAvailable": synctex_ok,
        "output": output
    });
    if pdf_fresh {
        if let (Some(key), Some(outputs)) = (inputs, build_cache::outputs(&outdir, stem)) {
            if build_cache::inputs(root, abs_tex).await.as_ref() == Some(&key) {
                *cache = Some(build_cache::BuildCache { inputs: key, outputs, result: result.clone() });
            }
        }
    }
    Ok(Json(result))
}

pub async fn api_compile_snippet(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SnippetReq>,
) -> ApiResult<Json<Value>> {
    let _cache = state.build_cache.try_lock()
        .map_err(|_| ApiError::conflict("已有编译或清理任务，请稍候"))?;
    let root = state.require_root().await?;
    let source = body
        .source
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("缺少选段源码"))?;
    let outdir = root.join(".latex-tools").join("build").join("_snippet");
    fs::create_dir_all(&outdir).map_err(|_| ApiError::internal("无法创建选段编译目录"))?;
    let snippet_tex = outdir.join("snippet.tex");
    fs::write(&snippet_tex, source.as_bytes()).map_err(|_| ApiError::internal("写入选段源码失败"))?;

    let token = body
        .token
        .unwrap_or_else(|| format!("snip-{}", now_ms()));
    let extra_dir = body
        .root_file
        .as_deref()
        .and_then(|rf| normalize_rel_path(rf).ok())
        .map(|rel| root.join(rel))
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .filter(|d| d != &root);
    let (ok, cancelled, output, duration_ms) = run_tectonic(
        &state,
        &root,
        &outdir,
        &snippet_tex,
        extra_dir.as_deref(),
        token,
        SNIPPET_TIMEOUT_SECS,
    )
    .await?;

    if cancelled {
        return Ok(Json(json!({ "ok": false, "cancelled": true, "snippet": true })));
    }
    let after = fingerprint_of(&outdir, "snippet.pdf");
    let pdf_available = after.is_some();
    let editor_file = body.editor_file.as_deref().unwrap_or("main.tex");
    let from_line = body.from_line.unwrap_or(1).max(1);
    let body_start = body.body_start.unwrap_or(1).max(1);
    let mut diagnostics = if ok {
        Vec::new()
    } else {
        parse_diagnostics(&output, editor_file)
    };
    for d in &mut diagnostics {
        if let Some(ln) = d.get("line").and_then(|v| v.as_u64()) {
            let mapped = if (ln as usize) >= body_start {
                from_line + (ln as usize) - body_start
            } else {
                from_line
            };
            d["line"] = json!(mapped);
            d["file"] = json!(editor_file);
        }
    }
    Ok(Json(json!({
        "ok": ok,
        "snippet": true,
        "durationMs": duration_ms,
        "diagnostics": diagnostics,
        "pdfAvailable": pdf_available,
        "pdfFresh": ok && pdf_available,
        "pdfStale": !ok && pdf_available,
        "pdfFingerprint": after.map(|x| x.0),
        "pdfUrl": if pdf_available { Some(format!("/api/pdf?snippet=1&t={}", now_ms())) } else { None },
        "synctexAvailable": false,
        "output": output
    })))
}

pub async fn api_compile_cancel(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CancelReq>,
) -> Json<Value> {
    let mut guard = state.compile_job.lock().await;
    if let Some(job) = guard.as_mut() {
        if body.token.as_deref().map(|t| t == job.token).unwrap_or(true) {
            if let Some(tx) = job.cancel_tx.take() {
                let _ = tx.send(());
            }
            kill_process_group(job.child_pid.load(Ordering::SeqCst));
        }
    }
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
pub struct PdfQuery {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    pub snippet: Option<String>,
    pub download: Option<String>,
}

fn resolve_pdf_path(root: &Path, q: &PdfQuery) -> ApiResult<(PathBuf, String)> {
    if q.snippet.as_deref() == Some("1") {
        let p = root
            .join(".latex-tools")
            .join("build")
            .join("_snippet")
            .join("snippet.pdf");
        return Ok((p, "snippet.pdf".into()));
    }
    let raw = q.root_file.as_deref().unwrap_or("main.tex");
    let rel = normalize_rel_path(raw)?;
    let stem = Path::new(&rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("main");
    let p = build_dir_for(root, &rel).join(format!("{stem}.pdf"));
    Ok((p, format!("{stem}.pdf")))
}

pub async fn api_pdf_info(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PdfQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let raw = q.root_file.as_deref().unwrap_or("main.tex");
    let rel = normalize_rel_path(raw)?;
    let stem = Path::new(&rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("main");
    let dir = build_dir_for(&root, &rel);
    if let Some((fp, ms, _)) = fingerprint_of(&dir, &format!("{stem}.pdf")) {
        let synctex = fingerprint_of(&dir, &format!("{stem}.synctex.gz")).is_some();
        return Ok(Json(json!({
            "available": true,
            "pdfFingerprint": fp,
            "mtimeMs": ms,
            "synctexAvailable": synctex,
            "pdfUrl": format!("/api/pdf?rootFile={}&t={}", urlencoding::encode(&rel), now_ms())
        })));
    }
    Ok(Json(json!({ "available": false })))
}

pub async fn api_pdf(
    State(state): State<Arc<AppState>>,
    method: Method,
    Query(q): Query<PdfQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (pdf_path, filename) = resolve_pdf_path(&root, &q)?;
    let lmeta = fs::symlink_metadata(&pdf_path).map_err(|_| ApiError::not_found("PDF 尚未生成"))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(ApiError::bad_request("禁止读取符号链接 PDF"));
    }
    let real = fs::canonicalize(&pdf_path).map_err(|_| ApiError::not_found("PDF 不存在"))?;
    if !inside(&root, &real) {
        return Err(ApiError::bad_request("PDF 路径越界"));
    }
    let total = lmeta.len();
    let etag = format!("\"{:.3}-{total}\"", mtime_ms(&lmeta));
    if let Some(inm) = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if inm == etag {
            return Ok(StatusCode::NOT_MODIFIED.into_response());
        }
    }
    let disp_kind = if q.download.as_deref() == Some("1") {
        "attachment"
    } else {
        "inline"
    };
    let disp = format!("{disp_kind}; filename=\"{filename}\"");

    // HEAD probe reads 0 bytes from disk
    if method == Method::HEAD {
        return Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/pdf".to_string()),
                (header::ACCEPT_RANGES, "bytes".to_string()),
                (header::CONTENT_LENGTH, total.to_string()),
                (header::ETAG, etag),
                (header::CONTENT_DISPOSITION, disp),
            ],
            Vec::<u8>::new(),
        )
            .into_response());
    }

    // Zero-full-read seeking HTTP Range support: only reads requested bytes from disk!
    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            if let Some((s_str, e_str)) = spec.split_once('-') {
                let start = s_str.parse::<u64>().unwrap_or(0);
                let end = e_str
                    .parse::<u64>()
                    .ok()
                    .map(|v| v.min(total.saturating_sub(1)))
                    .unwrap_or_else(|| total.saturating_sub(1));
                if start < total && start <= end {
                    let len = (end - start + 1) as usize;
                    let mut f = tokio::fs::File::open(&real)
                        .await
                        .map_err(|_| ApiError::not_found("无法打开 PDF"))?;
                    f.seek(SeekFrom::Start(start))
                        .await
                        .map_err(|_| ApiError::internal("PDF 定位失败"))?;
                    let mut slice = vec![0u8; len];
                    f.read_exact(&mut slice)
                        .await
                        .map_err(|_| ApiError::internal("PDF 读取分段失败"))?;
                    return Ok((
                        StatusCode::PARTIAL_CONTENT,
                        [
                            (header::CONTENT_TYPE, "application/pdf".to_string()),
                            (header::ACCEPT_RANGES, "bytes".to_string()),
                            (header::CONTENT_LENGTH, len.to_string()),
                            (
                                header::CONTENT_RANGE,
                                format!("bytes {start}-{end}/{total}"),
                            ),
                            (header::ETAG, etag),
                            (header::CONTENT_DISPOSITION, disp),
                        ],
                        slice,
                    )
                        .into_response());
                }
            }
        }
    }

    let data = tokio::fs::read(&real)
        .await
        .map_err(|_| ApiError::not_found("无法读取 PDF"))?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/pdf".to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CONTENT_LENGTH, data.len().to_string()),
            (header::ETAG, etag),
            (header::CONTENT_DISPOSITION, disp),
        ],
        data,
    )
        .into_response())
}

pub async fn api_pdf_reveal(
    State(state): State<Arc<AppState>>,
    Json(body): Json<PdfQuery>,
) -> ApiResult<Json<Value>> {
    let root = state.require_root().await?;
    let (pdf_path, _) = resolve_pdf_path(&root, &body)?;
    if !pdf_path.exists() {
        return Err(ApiError::not_found("PDF 文件尚未生成"));
    }
    let _ = tokio::process::Command::new("open")
        .args(["-R", pdf_path.to_string_lossy().as_ref()])
        .status()
        .await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn api_build_clean(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let mut cache = state.build_cache.try_lock()
        .map_err(|_| ApiError::conflict("已有编译或清理任务，请稍候"))?;
    *cache = None;
    let root = state.require_root().await?;
    if state.compile_job.lock().await.is_some() {
        return Err(ApiError::conflict("编译正在进行，请稍候再清理缓存"));
    }
    let build_root = root.join(".latex-tools").join("build");
    if build_root.exists() {
        let _ = fs::remove_dir_all(&build_root);
    }
    state.synctex_cache.write().await.clear();
    Ok(Json(json!({ "ok": true, "removed": true })))
}
