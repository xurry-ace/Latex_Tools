// Compiling with Tectonic, cancelling, PDF delivery and the build cache.
//
// Decisions carried over from docs/round-2026-11-12-contract.md:
// - one compile at a time; the slot is claimed before the request body is read and is released by a guard, so
//   no early return, panic or dropped connection can leave it locked;
// - the engine runs in its own process group: a user cancel sends SIGINT (TeX flushes a readable log), a timeout
//   sends SIGTERM (a wedged TeX may sit on SIGINT), and both escalate to SIGKILL after five seconds;
// - freshness is decided by comparing nanosecond fingerprints with the ones taken before the run, never by the
//   wall clock, and the PDF URL carries that fingerprint so an unchanged PDF keeps its URL.
use crate::{build_cache, diagnostics, files, http, state::*};
use axum::{
    extract::{FromRequest, Query, Request, State},
    http::{HeaderMap, Method},
    response::Response,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{io::AsyncReadExt, sync::oneshot};

/// PDFs are streamed from disk, so the cap only guards against nonsense; a thesis with high-resolution figures
/// easily passes the old 25 MB.
pub const PDF_MAX_BYTES: u64 = 512 * 1024 * 1024;
const OUTPUT_LIMIT: usize = 2_000_000;
const STALE_ARTEFACTS: &[&str] = &[".log", ".synctex.gz", ".aux", ".bbl", ".blg", ".toc", ".out"];

// ─────────────────────────────── engine lookup ───────────────────────────────

fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// `TECTONIC_BIN`, then `PATH`, then the usual install folders. An app started from Finder has no shell PATH, so
/// Homebrew, MacPorts and `cargo install` locations are probed explicitly, and so is the Tectonic that the Codex
/// runtime keeps in `~/.cache/codex-runtimes/<runtime>/dependencies/native/tectonic/` — on some machines that is
/// the only one installed.
pub fn find_tectonic_binary() -> PathBuf {
    if let Some(explicit) = std::env::var_os("TECTONIC_BIN").filter(|v| !v.is_empty()) {
        return PathBuf::from(explicit);
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("tectonic");
            if executable(&candidate) {
                return candidate;
            }
        }
    }
    let mut candidates = vec![
        PathBuf::from("/opt/homebrew/bin/tectonic"),
        PathBuf::from("/usr/local/bin/tectonic"),
        PathBuf::from("/opt/local/bin/tectonic"),
    ];
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        candidates.push(home.join(".cargo/bin/tectonic"));
        let runtimes = home.join(".cache/codex-runtimes");
        candidates.push(runtimes.join("codex-primary-runtime/dependencies/native/tectonic/tectonic"));
        let mut others: Vec<PathBuf> = std::fs::read_dir(&runtimes)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("dependencies/native/tectonic/tectonic"))
            .collect();
        others.sort();
        candidates.extend(others);
    }
    candidates.into_iter().find(|c| executable(c)).unwrap_or_else(|| PathBuf::from("tectonic"))
}

// ─────────────────────────────── process groups ───────────────────────────────

pub fn signal_group(pid: i32, signal: i32) {
    if pid > 0 {
        unsafe {
            libc::killpg(pid, signal);
        }
    }
}

/// Kills the running engine's whole group at once; used when the server itself shuts down.
pub fn kill_running_engine(state: &AppState) {
    signal_group(state.engine_pid(), libc::SIGKILL);
}

// ─────────────────────────────── the compile slot ───────────────────────────────

/// Owns the compile slot. Dropping it — normal return, error, panic, or the client going away — releases the
/// slot and kills an engine group that is still running, so nothing can keep every later compile answering 409.
pub struct SlotGuard {
    state: Arc<AppState>,
    id: u64,
}

impl SlotGuard {
    pub fn claim(state: &Arc<AppState>) -> ApiResult<Self> {
        let mut slot = state.compile_job.lock().map_err(|_| ApiError::internal("编译状态异常"))?;
        if slot.is_some() {
            return Err(ApiError::conflict("已有编译任务正在进行"));
        }
        let id = state.next_job_id.fetch_add(1, Ordering::SeqCst);
        *slot = Some(ActiveCompile { id, token: None, pid: 0, cancelled: false, cancel_tx: None });
        Ok(Self { state: state.clone(), id })
    }

    fn with_job<T>(&self, f: impl FnOnce(&mut ActiveCompile) -> T) -> Option<T> {
        let mut slot = self.state.compile_job.lock().ok()?;
        slot.as_mut().filter(|job| job.id == self.id).map(f)
    }
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.state.compile_job.lock() {
            if slot.as_ref().is_some_and(|job| job.id == self.id) {
                if let Some(job) = slot.take() {
                    signal_group(job.pid, libc::SIGKILL);
                }
            }
        }
    }
}

fn compile_token(input: &Value) -> ApiResult<Option<String>> {
    match input.get("token") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s))
            if s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) =>
        {
            Ok(Some(s.clone()))
        }
        _ => Err(ApiError::bad_request("编译标识无效")),
    }
}

// ─────────────────────────────── running the engine ───────────────────────────────

struct EngineRun {
    code: Option<i32>,
    output: String,
    timed_out: bool,
    cancelled: bool,
    spawn_error: Option<std::io::Error>,
}

/// Collects stdout and stderr in arrival order, decoding each stream on its own so a split UTF-8 sequence is
/// never corrupted, and drops everything past the cap instead of growing without bound.
#[derive(Default)]
struct OutputSink {
    text: String,
    clipped: bool,
}

async fn pump(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    sink: Arc<std::sync::Mutex<OutputSink>>,
    started: Instant,
    last_output: Arc<AtomicU64>,
) {
    let mut buf = [0u8; 16 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let n = match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        last_output.store(started.elapsed().as_millis() as u64, Ordering::SeqCst);
        pending.extend_from_slice(&buf[..n]);
        let valid = match std::str::from_utf8(&pending) {
            Ok(_) => pending.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => pending.len(),
        };
        let chunk: Vec<u8> = pending.drain(..valid).collect();
        append(&sink, &String::from_utf8_lossy(&chunk));
    }
    if !pending.is_empty() {
        append(&sink, &String::from_utf8_lossy(&pending));
    }
}

fn append(sink: &std::sync::Mutex<OutputSink>, text: &str) {
    let Ok(mut sink) = sink.lock() else { return };
    if sink.text.len() >= OUTPUT_LIMIT {
        sink.clipped = true;
        return;
    }
    let room = OUTPUT_LIMIT - sink.text.len();
    if text.len() > room {
        let mut cut = room;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        sink.text.push_str(&text[..cut]);
        sink.clipped = true;
    } else {
        sink.text.push_str(text);
    }
}

/// `silence` is how long the engine may print nothing before it is stopped: a first compile that downloads fonts
/// for minutes keeps printing progress and is left alone, a wedged one goes quiet. `compile_max()` caps any run.
async fn run_engine(guard: &SlotGuard, args: Vec<String>, cwd: &Path, silence: Duration) -> EngineRun {
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    let mut command = std::process::Command::new(find_tectonic_binary());
    command
        .args(&args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .process_group(0);
    let mut command = tokio::process::Command::from(command);
    command.kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return EngineRun { code: None, output: String::new(), timed_out: false, cancelled: false, spawn_error: Some(error) }
        }
    };
    let pid = child.id().map(|p| p as i32).unwrap_or(0);
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    guard.with_job(|job| {
        job.pid = pid;
        job.cancel_tx = Some(cancel_tx);
    });

    let sink = Arc::new(std::sync::Mutex::new(OutputSink::default()));
    let started = Instant::now();
    let last_output = Arc::new(AtomicU64::new(0));
    let readers = [
        child.stdout.take().map(|out| tokio::spawn(pump(out, sink.clone(), started, last_output.clone()))),
        child.stderr.take().map(|err| tokio::spawn(pump(err, sink.clone(), started, last_output.clone()))),
    ];

    let cap = compile_max();
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    let mut cancelled = false;
    let mut timed_out = false;
    let mut escalate_at: Option<Instant> = None;
    let status = loop {
        let escalation = async {
            match escalate_at {
                Some(at) => tokio::time::sleep_until(at.into()).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::select! {
            status = child.wait() => break status.ok(),
            _ = &mut cancel_rx, if !cancelled && !timed_out => {
                cancelled = true;
                signal_group(pid, libc::SIGINT);
                escalate_at = Some(Instant::now() + Duration::from_secs(5));
            }
            _ = tick.tick(), if !timed_out && !cancelled => {
                let elapsed = started.elapsed();
                let quiet = elapsed.saturating_sub(Duration::from_millis(last_output.load(Ordering::SeqCst)));
                if quiet >= silence || elapsed >= cap {
                    timed_out = true;
                    signal_group(pid, libc::SIGTERM);
                    escalate_at = Some(Instant::now() + Duration::from_secs(5));
                }
            }
            _ = escalation => {
                signal_group(pid, libc::SIGKILL);
                escalate_at = None;
            }
        }
    };
    // Whatever the engine left behind in its group stops writing into the build directory now; the slot no
    // longer points at a group that may already be gone.
    signal_group(pid, libc::SIGKILL);
    guard.with_job(|job| job.pid = 0);
    for reader in readers.into_iter().flatten() {
        let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;
    }
    let sink = std::mem::take(&mut *sink.lock().unwrap());
    let mut output = sink.text;
    if sink.clipped {
        output.push_str("\n[输出过长，已截断]");
    }
    let cancelled = cancelled || guard.with_job(|job| job.cancelled).unwrap_or(false);
    let code = status.and_then(|s| if s.signal().is_some() { None } else { s.code() });
    EngineRun { code, output, timed_out, cancelled, spawn_error: None }
}

fn engine_failure(error: &std::io::Error) -> ApiError {
    eprintln!("[500] engine spawn failed: {error}");
    if error.kind() == std::io::ErrorKind::NotFound {
        ApiError::internal("本机未找到 Tectonic，请先安装：brew install tectonic")
    } else {
        ApiError::internal("无法启动编译引擎，请确认 Tectonic 仍可执行")
    }
}

// ─────────────────────────────── results ───────────────────────────────

fn fingerprint_of(dir: &Path, name: &str) -> Option<String> {
    let meta = std::fs::metadata(dir.join(name)).ok()?;
    meta.is_file().then(|| fingerprint(&meta))
}

fn clear_stale_artefacts(outdir: &Path, stem: &str) {
    for ext in STALE_ARTEFACTS {
        let _ = std::fs::remove_file(outdir.join(format!("{stem}{ext}")));
    }
}

struct CompileRun {
    snippet: bool,
    rel: String,
    outdir: PathBuf,
    stem: String,
    pdf_before: Option<String>,
    synctex_before: Option<String>,
    editor_file: Option<String>,
    from_line: u64,
    body_line: u64,
    duration_ms: u64,
}

async fn response_body(state: &AppState, root: &Path, run: &CompileRun, engine: &EngineRun) -> Value {
    let cancelled = engine.cancelled;
    let ok = !cancelled && !engine.timed_out && engine.code == Some(0);
    let output = if cancelled { String::new() } else { engine.output.clone() };
    let mut known = files::file_paths(state, root).await;
    if run.snippet {
        known.push("snippet.tex".into());
    }
    let log_output = if cancelled {
        String::new()
    } else {
        std::fs::read(run.outdir.join(format!("{}.log", run.stem)))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    };
    // On failure Tectonic's stdout is often a bare "engine had an unrecoverable error"; the real file and line
    // live in the .log, so a failed run is parsed from both texts together.
    let parsed = if cancelled {
        diagnostics::DiagnosticList { items: Vec::new(), total: 0 }
    } else {
        let text = if ok || log_output.is_empty() { output.clone() } else { format!("{output}\n{log_output}") };
        let fallback = if run.snippet { "snippet.tex" } else { run.rel.as_str() };
        diagnostics::diagnostic_list(&text, fallback, &log_output, &known)
    };
    let items = if run.snippet {
        diagnostics::map_snippet(parsed.items, run.editor_file.as_deref(), run.from_line, run.body_line)
    } else {
        parsed.items
    };

    let pdf_name = format!("{}.pdf", run.stem);
    let pdf = fingerprint_of(&run.outdir, &pdf_name);
    let synctex = fingerprint_of(&run.outdir, &format!("{}.synctex.gz", run.stem));
    let fresh = |now: &Option<String>, before: &Option<String>| now.is_some() && (before.is_none() || before != now);
    let pdf_fresh = if cancelled {
        run.pdf_before.is_some() && pdf.is_some() && pdf != run.pdf_before
    } else {
        fresh(&pdf, &run.pdf_before)
    };
    let pdf_fingerprint = if cancelled { run.pdf_before.clone() } else { pdf.clone() };
    let version = pdf_fingerprint.clone().unwrap_or_else(|| now_ms().to_string());
    let pdf_url = if cancelled {
        Value::Null
    } else if run.snippet {
        json!(format!("/api/pdf?snippet=1&v={}", urlencoding::encode(&version)))
    } else {
        json!(format!("/api/pdf?rootFile={}&v={}", urlencoding::encode(&run.rel), urlencoding::encode(&version)))
    };
    let mut body = json!({
        "ok": ok,
        "cached": false,
        "timedOut": engine.timed_out,
        "cancelled": cancelled,
        "durationMs": run.duration_ms,
        "output": output,
        "diagnostics": items.iter().map(diagnostics::Diagnostic::to_json).collect::<Vec<_>>(),
        "diagnosticsTotal": parsed.total,
        "diagnosticsTruncated": parsed.total > items.len(),
        "pdfAvailable": pdf.is_some() && !cancelled,
        "pdfFresh": pdf_fresh,
        "pdfStale": pdf.is_some() && !pdf_fresh,
        "synctexAvailable": fresh(&synctex, &run.synctex_before) && !cancelled,
        "pdfFingerprint": pdf_fingerprint,
        "pdfUrl": pdf_url,
    });
    if run.snippet {
        body["snippet"] = json!(true);
    }
    body
}

// ─────────────────────────────── endpoints ───────────────────────────────

/// The compile keeps running in its own task: a reload or closed tab must neither cancel the engine half-way
/// nor leave the slot claimed. The request merely waits for the task's answer.
pub async fn api_compile(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let guard = SlotGuard::claim(&state)?;
    let task = tokio::spawn(compile_full(state, root, guard, req));
    task.await.map_err(|_| ApiError::internal("编译任务异常"))?
}

pub async fn api_compile_snippet(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let guard = SlotGuard::claim(&state)?;
    let task = tokio::spawn(compile_snippet(state, root, guard, req));
    task.await.map_err(|_| ApiError::internal("编译任务异常"))?
}

async fn compile_full(state: Arc<AppState>, root: PathBuf, guard: SlotGuard, req: Request) -> ApiResult<Response> {
    let ApiJson(input) = ApiJson::from_request(req, &()).await?;
    let token = compile_token(&input)?;
    guard.with_job(|job| job.token = token);
    let (absolute, rel) = project_file(&root, input.get("rootFile"), false, TEX_ONLY)?;
    let outdir = safe_build_subdir(&root, &build_id(&rel))?;
    let stem = stem_of(&rel);
    let allow_reuse = bool_field(&input, "allowReuse");

    // Saving with「保存即编译」fires many compiles; an unchanged project reuses the last result of this process.
    let inputs = build_cache::inputs(root.clone(), absolute.clone()).await;
    {
        let mut cache = state.build_cache.lock().await;
        if allow_reuse {
            if let (Some(key), Some(hit)) = (&inputs, cache.as_ref()) {
                if *key == hit.inputs && build_cache::outputs(&outdir, &stem).as_ref() == Some(&hit.outputs) {
                    let mut result = hit.result.clone();
                    result["cached"] = json!(true);
                    result["durationMs"] = json!(0);
                    return Ok(reply(200, result));
                }
            }
        }
        *cache = None;
    }

    clear_stale_artefacts(&outdir, &stem);
    let pdf_before = fingerprint_of(&outdir, &format!("{stem}.pdf"));
    let synctex_before = fingerprint_of(&outdir, &format!("{stem}.synctex.gz"));
    let mut args: Vec<String> = ["-X", "compile", "--keep-logs", "--synctex", "--print"].iter().map(|s| s.to_string()).collect();
    args.push("-Z".into());
    args.push(format!("search-path={}", root.display()));
    if let Some(dir) = absolute.parent().filter(|d| *d != root.as_path()) {
        args.push("-Z".into());
        args.push(format!("search-path={}", dir.display()));
    }
    args.push("--outdir".into());
    args.push(outdir.to_string_lossy().into_owned());
    args.push(absolute.to_string_lossy().into_owned());

    let started = Instant::now();
    let engine = run_engine(&guard, args, &root, compile_timeout()).await;
    if let Some(error) = &engine.spawn_error {
        return Err(engine_failure(error));
    }
    let run = CompileRun {
        snippet: false,
        rel: rel.clone(),
        outdir: outdir.clone(),
        stem: stem.clone(),
        pdf_before,
        synctex_before,
        editor_file: None,
        from_line: 1,
        body_line: 1,
        duration_ms: started.elapsed().as_millis() as u64,
    };
    let body = response_body(&state, &root, &run, &engine).await;
    drop(guard);

    if body["ok"] == json!(true) && body["pdfFresh"] == json!(true) {
        if let (Some(key), Some(outputs)) = (inputs, build_cache::outputs(&outdir, &stem)) {
            // Only a project that did not change while the engine ran may be reused later.
            if build_cache::inputs(root, absolute).await.as_ref() == Some(&key) {
                *state.build_cache.lock().await = Some(build_cache::BuildCache { inputs: key, outputs, result: body.clone() });
            }
        }
    }
    Ok(reply(200, body))
}

async fn compile_snippet(state: Arc<AppState>, root: PathBuf, guard: SlotGuard, req: Request) -> ApiResult<Response> {
    let ApiJson(input) = ApiJson::from_request(req, &()).await?;
    let token = compile_token(&input)?;
    guard.with_job(|job| job.token = token);
    let source = match input.get("source").and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => return Err(ApiError::bad_request("选段内容为空")),
    };
    if source.encode_utf16().count() > 500_000 {
        return Err(ApiError::new(413, "选段内容过长"));
    }
    let truthy = |name: &str| input.get(name).filter(|v| !v.is_null() && v.as_str() != Some("") && *v != &json!(false));
    let editor_file = match truthy("editorFile") {
        Some(value) => Some(project_file(&root, Some(value), false, TEX_ONLY)?.1),
        None => None,
    };
    let valid_root = match truthy("rootFile") {
        Some(value) => Some(project_file(&root, Some(value), false, TEX_ONLY)?.0),
        None => None,
    };
    let positive = |name: &str| num_field(&input, name).filter(|n| *n > 0.0).map(|n| n as u64).unwrap_or(1);
    let outdir = safe_build_subdir(&root, "_snippet")?;
    clear_stale_artefacts(&outdir, "snippet");
    let pdf_before = fingerprint_of(&outdir, "snippet.pdf");
    let synctex_before = fingerprint_of(&outdir, "snippet.synctex.gz");
    // The client sends a complete document, preamble included; it is written verbatim so the log's line numbers
    // are this file's line numbers.
    let snippet_tex = outdir.join("snippet.tex");
    std::fs::write(&snippet_tex, source.as_bytes())?;
    let mut args: Vec<String> = ["-X", "compile", "--keep-logs", "--print"].iter().map(|s| s.to_string()).collect();
    args.push("-Z".into());
    args.push(format!("search-path={}", root.display()));
    if let Some(dir) = valid_root.as_ref().and_then(|p| p.parent()).filter(|d| *d != root.as_path()) {
        args.push("-Z".into());
        args.push(format!("search-path={}", dir.display()));
    }
    args.push("--outdir".into());
    args.push(outdir.to_string_lossy().into_owned());
    args.push(snippet_tex.to_string_lossy().into_owned());

    let started = Instant::now();
    let engine = run_engine(&guard, args, &root, snippet_timeout()).await;
    if let Some(error) = &engine.spawn_error {
        return Err(engine_failure(error));
    }
    let run = CompileRun {
        snippet: true,
        rel: String::new(),
        outdir,
        stem: "snippet".into(),
        pdf_before,
        synctex_before,
        editor_file,
        from_line: positive("fromLine"),
        body_line: positive("bodyStart"),
        duration_ms: started.elapsed().as_millis() as u64,
    };
    let body = response_body(&state, &root, &run, &engine).await;
    drop(guard);
    Ok(reply(200, body))
}

/// Cancelling never deletes anything: the interrupted run reports nothing as its own result and the next compile
/// judges what is on disk by its fingerprint. An unknown or finished token is answered, never 404.
pub async fn api_compile_cancel(State(state): State<Arc<AppState>>, LenientJson(input): LenientJson) -> ApiResult<Response> {
    let token = compile_token(&input)?;
    let cancelled = {
        let mut slot = state.compile_job.lock().map_err(|_| ApiError::internal("编译状态异常"))?;
        match slot.as_mut() {
            Some(job) if job.pid > 0 && !job.cancelled && token.as_ref().is_none_or(|t| Some(t) == job.token.as_ref()) => {
                job.cancelled = true;
                if let Some(tx) = job.cancel_tx.take() {
                    let _ = tx.send(());
                }
                true
            }
            _ => false,
        }
    };
    Ok(reply(200, json!({ "ok": true, "cancelled": cancelled })))
}

#[derive(Deserialize)]
pub struct PdfQuery {
    #[serde(rename = "rootFile")]
    pub root_file: Option<String>,
    pub snippet: Option<String>,
    pub download: Option<String>,
}

fn pdf_location(root: &Path, snippet: bool, root_file: Option<&str>) -> ApiResult<(PathBuf, String)> {
    if snippet {
        return Ok((build_subdir_for_read(root, "_snippet")?.join("snippet.pdf"), "snippet.pdf".into()));
    }
    let value = root_file.map(|s| Value::String(s.to_string()));
    let (_, rel) = project_file(root, value.as_ref(), false, TEX_ONLY)?;
    let name = format!("{}.pdf", stem_of(&rel));
    Ok((build_subdir_for_read(root, &build_id(&rel))?.join(&name), name))
}

pub async fn api_pdf(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
    Query(q): Query<PdfQuery>,
) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (pdf_path, name) = pdf_location(&root, q.snippet.as_deref() == Some("1"), q.root_file.as_deref())?;
    let checked = std::fs::canonicalize(&pdf_path)?;
    if !inside(&root, &checked) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    let disposition = http::content_disposition(if q.download.as_deref() == Some("1") { "attachment" } else { "inline" }, &name);
    http::send_file(
        &method,
        &headers,
        &checked,
        http::SendOptions { content_type: "application/pdf", disposition: Some(disposition), max_bytes: Some(PDF_MAX_BYTES) },
    )
    .await
}

pub async fn api_pdf_info(State(state): State<Arc<AppState>>, Query(q): Query<PdfQuery>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let unavailable = || reply(200, json!({ "available": false, "pdfUrl": null, "pdfFingerprint": null, "synctexAvailable": false }));
    let value = q.root_file.clone().map(Value::String);
    let (_, rel) = project_file(&root, value.as_ref(), false, TEX_ONLY)?;
    let stem = stem_of(&rel);
    let outdir = match build_subdir_for_read(&root, &build_id(&rel)) {
        Ok(dir) => dir,
        Err(error) if error.status.as_u16() == 404 => return Ok(unavailable()),
        Err(error) => return Err(error),
    };
    let real_pdf = match std::fs::canonicalize(outdir.join(format!("{stem}.pdf"))) {
        Ok(real) => real,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(unavailable()),
        Err(error) => return Err(error.into()),
    };
    if !inside(&root, &real_pdf) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    let meta = std::fs::metadata(&real_pdf)?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > PDF_MAX_BYTES {
        return Ok(unavailable());
    }
    let pdf_fingerprint = fingerprint(&meta);
    let synctex_available = std::fs::canonicalize(outdir.join(format!("{stem}.synctex.gz")))
        .ok()
        .filter(|real| inside(&root, real))
        .and_then(|real| std::fs::metadata(real).ok())
        .is_some_and(|m| m.is_file());
    Ok(reply(
        200,
        json!({
            "available": true,
            "pdfUrl": format!("/api/pdf?rootFile={}&v={}", urlencoding::encode(&rel), urlencoding::encode(&pdf_fingerprint)),
            "pdfFingerprint": pdf_fingerprint,
            "mtimeMs": (mtime_ns(&meta) / 1_000_000) as u64,
            "size": meta.len(),
            "synctexAvailable": synctex_available
        }),
    ))
}

pub async fn api_pdf_reveal(State(state): State<Arc<AppState>>, ApiJson(input): ApiJson) -> ApiResult<Response> {
    let root = state.require_root().await?;
    let (_, rel) = project_file(&root, input.get("rootFile"), false, TEX_ONLY)?;
    let pdf = root.join(".latex-tools").join("build").join(build_id(&rel)).join(format!("{}.pdf", stem_of(&rel)));
    let checked = match std::fs::canonicalize(&pdf) {
        Ok(real) => real,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::not_found("尚未找到编译生成的 PDF，请先编译"))
        }
        Err(error) => return Err(error.into()),
    };
    if !inside(&root, &checked) {
        return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
    }
    if !cfg!(target_os = "macos") {
        return Err(ApiError::bad_request("仅支持在 macOS Finder 中定位"));
    }
    files::reveal_in_finder(&checked, true).await;
    Ok(reply(200, json!({ "ok": true, "pdfPath": checked.to_string_lossy() })))
}

fn clean_failure_reason(error: &std::io::Error) -> &'static str {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "没有权限删除，可能有其他程序正在使用",
        _ if matches!(error.raw_os_error(), Some(libc::EBUSY) | Some(libc::ENOTEMPTY)) => "文件正被占用",
        _ => "删除失败",
    }
}

/// Every entry is removed on its own and each failure is named: `ok: true` after a failed delete told the user
/// their cache was gone while it was still there.
pub async fn api_build_clean(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let root = state.require_root().await?;
    if state.compiling() {
        return Err(ApiError::conflict("编译正在进行，请稍候再清理"));
    }
    *state.build_cache.lock().await = None;
    let dot = root.join(".latex-tools");
    let target = dot.join("build");
    let real_target = (|| -> ApiResult<Option<PathBuf>> {
        let dot_meta = match std::fs::symlink_metadata(&dot) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if dot_meta.file_type().is_symlink() {
            return Err(ApiError::bad_request(".latex-tools 目录不能是符号链接"));
        }
        let target_meta = match std::fs::symlink_metadata(&target) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        if target_meta.file_type().is_symlink() {
            return Err(ApiError::bad_request(".latex-tools/build 不能是符号链接"));
        }
        let real = std::fs::canonicalize(&target)?;
        if !inside(&root, &real) {
            return Err(ApiError::bad_request("不能访问项目目录之外的文件"));
        }
        Ok(Some(real))
    })()?;
    let Some(real_target) = real_target else {
        return Ok(reply(200, json!({ "ok": true, "cleaned": 0, "remaining": 0, "failures": [] })));
    };
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(&real_target)?.flatten().collect();
    let mut failures = Vec::new();
    let mut cleaned = 0usize;
    for entry in &entries {
        let path = entry.path();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let result = if is_dir { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        match result {
            Ok(()) => cleaned += 1,
            Err(error) => failures.push(json!({ "name": entry.file_name().to_string_lossy(), "reason": clean_failure_reason(&error) })),
        }
    }
    if let Err(error) = std::fs::remove_dir(&real_target) {
        if !matches!(error.raw_os_error(), Some(libc::ENOTEMPTY) | Some(libc::EEXIST)) && error.kind() != std::io::ErrorKind::NotFound {
            failures.push(json!({ "name": "build", "reason": clean_failure_reason(&error) }));
        }
    }
    state.synctex_cache.write().await.clear();
    state.invalidate_file_index().await;
    Ok(reply(
        200,
        json!({ "ok": failures.is_empty(), "cleaned": cleaned, "remaining": entries.len() - cleaned, "failures": failures }),
    ))
}
