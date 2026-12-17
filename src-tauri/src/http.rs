// Request guard, response headers, file streaming and the static frontend.
use crate::state::*;
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{io::SeekFrom, path::Path, sync::Arc, time::UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

/// No Origin header is sent by top-level navigations, `<img>` / `<script>` embeds, curl and tests, so a
/// cross-site page could otherwise read project files straight out of `/api/file`. Browsers always attach
/// `Sec-Fetch-Site`, which a page cannot forge, so an explicit value outside `same-origin` / `none` is refused
/// while command-line clients keep working. `same-site` is refused too: the app is served from one origin only,
/// so a page on another port of this machine has no business here.
pub async fn request_guard(req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !local_host(&host) {
        return ApiError::new(403, "仅允许本机访问").into_response();
    }
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        if origin.to_str().ok() != Some(format!("http://{host}").as_str()) {
            return ApiError::new(403, "不允许跨站请求").into_response();
        }
    }
    if let Some(site) = req.headers().get("sec-fetch-site") {
        let site = site.to_str().unwrap_or("").to_ascii_lowercase();
        if site != "same-origin" && site != "none" {
            return ApiError::new(403, "不允许跨站请求").into_response();
        }
    }
    next.run(req).await
}

fn local_host(host: &str) -> bool {
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    };
    (name == "localhost" || name == "127.0.0.1")
        && port.is_none_or(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// JSON answers are never cached and never sniffed (§9.2); hashed bundles are immutable, everything else under
/// the page is revalidated. The desktop window keeps one origin across launches, so a stale `index.html` or a
/// PDF.js asset from the previous version must never be served from the HTTP cache after an update.
pub async fn response_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;
    let success = res.status().is_success();
    let headers = res.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if path.starts_with("/assets/") && success {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    } else if !headers.contains_key(header::CACHE_CONTROL) {
        let is_api = path.starts_with("/api/");
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(if is_api { "no-store" } else { "no-cache" }),
        );
    }
    res
}

pub async fn method_not_allowed() -> ApiError {
    ApiError::new(405, "方法不允许")
}

// ─────────────────────────────── file responses ───────────────────────────────

pub struct SendOptions<'a> {
    pub content_type: &'a str,
    pub disposition: Option<String>,
    pub max_bytes: Option<u64>,
}

#[derive(Debug, PartialEq)]
struct ByteRange {
    start: u64,
    end: u64,
}

/// RFC 7233 byte ranges, including the suffix form `bytes=-500`. `None` means "cannot parse or satisfy".
fn parse_ranges(header: &str, size: u64) -> Option<Vec<ByteRange>> {
    let spec = header.trim().strip_prefix("bytes")?.trim_start().strip_prefix('=')?;
    let mut ranges = Vec::new();
    for piece in spec.split(',') {
        let piece = piece.trim();
        if piece.is_empty() {
            continue;
        }
        let (raw_start, raw_end) = piece.split_once('-')?;
        let (raw_start, raw_end) = (raw_start.trim(), raw_end.trim());
        let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
        if !digits(raw_start) || !digits(raw_end) || (raw_start.is_empty() && raw_end.is_empty()) {
            return None;
        }
        if raw_start.is_empty() {
            let count: u64 = raw_end.parse().ok()?;
            if count == 0 || size == 0 {
                return None;
            }
            ranges.push(ByteRange { start: size.saturating_sub(count), end: size - 1 });
            continue;
        }
        let start: u64 = raw_start.parse().ok()?;
        if start >= size {
            return None;
        }
        let end = if raw_end.is_empty() { size - 1 } else { raw_end.parse::<u64>().ok()?.min(size - 1) };
        if end < start {
            return None;
        }
        ranges.push(ByteRange { start, end });
    }
    if ranges.is_empty() {
        None
    } else {
        Some(ranges)
    }
}

pub fn http_date(time: std::time::SystemTime) -> String {
    httpdate::fmt_http_date(time)
}

/// Streams a file with ETag / Last-Modified / Range support, like `sendFile()` in the Node server. The size check
/// happens before the first byte, and the body is read from disk in chunks, never loaded whole.
pub async fn send_file(method: &Method, headers: &HeaderMap, absolute: &Path, options: SendOptions<'_>) -> ApiResult<Response> {
    let meta = tokio::fs::metadata(absolute).await?;
    if !meta.is_file() {
        return Err(ApiError::bad_request("这不是文件"));
    }
    let size = meta.len();
    if options.max_bytes.is_some_and(|max| size > max) {
        return Err(ApiError::new(413, "文件过大"));
    }
    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
    let etag = format!("\"{}-{}\"", js_round(mtime_ms(&meta)), size);
    let last_modified = http_date(modified);
    let header_str = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);

    if let Some(conditional) = header_str(header::IF_NONE_MATCH) {
        if conditional.split(',').any(|v| v.trim() == etag) {
            return Ok(Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, &etag)
                .header(header::LAST_MODIFIED, &last_modified)
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Body::empty())
                .unwrap());
        }
    }

    let builder = |status: StatusCode| {
        let mut b = Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, options.content_type)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ETAG, &etag)
            .header(header::LAST_MODIFIED, &last_modified)
            .header(header::CACHE_CONTROL, "no-cache");
        if let Some(disposition) = &options.disposition {
            b = b.header(header::CONTENT_DISPOSITION, disposition);
        }
        b
    };
    let head = method == Method::HEAD;

    if let Some(range) = header_str(header::RANGE) {
        // A stale `If-Range` means "send everything": the client's partial copy belongs to another version.
        let range_valid = header_str(header::IF_RANGE).is_none_or(|v| v == etag || v == last_modified);
        if range_valid {
            match parse_ranges(&range, size) {
                Some(ranges) if ranges.len() == 1 => {
                    let ByteRange { start, end } = ranges[0];
                    let len = end - start + 1;
                    let body = if head { Body::empty() } else { stream_region(absolute, start, len).await? };
                    return Ok(builder(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
                        .header(header::CONTENT_LENGTH, len)
                        .body(body)
                        .unwrap());
                }
                // A thesis PDF is one resource; several ranges are answered with the whole file.
                Some(_) => {}
                None => {
                    return Ok(builder(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                        .header(header::CONTENT_LENGTH, 0)
                        .body(Body::empty())
                        .unwrap());
                }
            }
        }
    }
    let body = if head { Body::empty() } else { stream_region(absolute, 0, size).await? };
    Ok(builder(StatusCode::OK).header(header::CONTENT_LENGTH, size).body(body).unwrap())
}

async fn stream_region(absolute: &Path, start: u64, len: u64) -> ApiResult<Body> {
    let mut file = tokio::fs::File::open(absolute).await?;
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    Ok(Body::from_stream(ReaderStream::new(file.take(len))))
}

/// `attachment; filename="…"; filename*=UTF-8''…` so Chinese PDF and ZIP names survive the download.
pub fn content_disposition(kind: &str, name: &str) -> String {
    if kind == "inline" {
        return "inline".into();
    }
    let ascii: String = name.chars().map(|c| if (' '..='~').contains(&c) && c != '"' { c } else { '_' }).collect();
    let ascii = if ascii.is_empty() { "document.pdf".to_string() } else { ascii };
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{}", urlencoding::encode(name))
}

// ─────────────────────────────── static frontend ───────────────────────────────

fn percent_decode_strict(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let value = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn static_mime(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("json") | Some("map") => "application/json",
        _ => "application/octet-stream",
    }
}

/// Everything outside `/api/` is the built frontend in `dist/`, and nothing else.
pub async fn fallback(State(state): State<Arc<AppState>>, method: Method, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") || path == "/api" {
        return ApiError::not_found("接口不存在").into_response();
    }
    if method != Method::GET && method != Method::HEAD {
        return ApiError::new(405, "方法不允许").into_response();
    }
    match serve_static(&state, &method, req.headers(), &path).await {
        Ok(res) => res,
        Err(error) => error.into_response(),
    }
}

async fn serve_static(state: &AppState, method: &Method, headers: &HeaderMap, raw_path: &str) -> ApiResult<Response> {
    let decoded = percent_decode_strict(raw_path).ok_or_else(|| ApiError::bad_request("地址无效"))?;
    if decoded.contains('\0') {
        return Err(ApiError::bad_request("地址无效"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in decoded.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(ApiError::new(403, "禁止访问"));
                }
            }
            other => parts.push(other),
        }
    }
    let target = if parts.is_empty() {
        state.dist_dir.join("index.html")
    } else {
        state.dist_dir.join(parts.join("/"))
    };
    let meta = tokio::fs::metadata(&target).await?;
    if !meta.is_file() {
        return Err(ApiError::not_found("页面不存在"));
    }
    send_file(method, headers, &target, SendOptions { content_type: static_mime(&target), disposition: None, max_bytes: None }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_rfc_7233() {
        assert_eq!(parse_ranges("bytes=0-9", 100), Some(vec![ByteRange { start: 0, end: 9 }]));
        assert_eq!(parse_ranges("bytes=-10", 100), Some(vec![ByteRange { start: 90, end: 99 }]));
        assert_eq!(parse_ranges("bytes=90-", 100), Some(vec![ByteRange { start: 90, end: 99 }]));
        assert_eq!(parse_ranges("bytes=50-500", 100), Some(vec![ByteRange { start: 50, end: 99 }]));
        assert_eq!(parse_ranges("bytes=-500", 100), Some(vec![ByteRange { start: 0, end: 99 }]));
        assert_eq!(parse_ranges("bytes=100-", 100), None);
        assert_eq!(parse_ranges("bytes=9-3", 100), None);
        assert_eq!(parse_ranges("items=0-1", 100), None);
        assert_eq!(parse_ranges("bytes=0-1,5-6", 100).map(|r| r.len()), Some(2));
    }

    #[test]
    fn strict_percent_decoding() {
        assert_eq!(percent_decode_strict("/a%20b").as_deref(), Some("/a b"));
        assert_eq!(percent_decode_strict("/%zz"), None);
        assert_eq!(percent_decode_strict("/%E4%B8%AD").as_deref(), Some("/中"));
    }

    #[test]
    fn local_hosts_only() {
        assert!(local_host("127.0.0.1:3210"));
        assert!(local_host("localhost"));
        assert!(!local_host("evil.example"));
        assert!(!local_host("127.0.0.1.evil.example:80"));
        assert!(!local_host("user@127.0.0.1"));
    }
}
