use crate::{analysis, compiler, files, state::*, studio, synctex};
use axum::{
    extract::{DefaultBodyLimit, Request},
    http::{header, HeaderValue},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
    Router,
};
use std::{net::SocketAddr, sync::Arc};
use tower_http::services::{ServeDir, ServeFile};

async fn static_cache_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;
    if path.starts_with("/assets/") || path.starts_with("/pdfjs/") {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    res
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let dist_dir = state.dist_dir.clone();
    let index_html = dist_dir.join("index.html");
    let static_service = ServeDir::new(&dist_dir).not_found_service(ServeFile::new(index_html));

    let api = Router::new()
        .route("/api/health", get(files::api_health))
        .route("/api/status", get(files::api_status))
        .route("/api/project/choose", post(files::api_project_choose))
        .route("/api/project/open", post(files::api_project_open))
        .route("/api/project/reveal", post(files::api_project_reveal))
        .route("/api/tree", get(files::api_tree))
        .route("/api/search", post(analysis::api_search))
        .route("/api/references", post(analysis::api_references))
        .route("/api/bib/fetch", post(analysis::api_bib_fetch))
        .route(
            "/api/file",
            get(files::api_file_get)
                .put(files::api_file_put)
                .post(files::api_file_post)
                .delete(files::api_file_delete),
        )
        .route("/api/file/rename", post(files::api_file_rename))
        .route("/api/file/reveal", post(files::api_file_reveal))
        .route("/api/file/restore-trash", post(files::api_trash_restore))
        .route(
            "/api/trash",
            get(files::api_trash_list).delete(files::api_trash_empty),
        )
        .route("/api/template", post(files::api_template))
        .route(
            "/api/upload",
            post(files::api_upload).layer(DefaultBodyLimit::max(21 * 1024 * 1024)),
        )
        .route("/api/asset", get(files::api_asset))
        .route("/api/compile", post(compiler::api_compile))
        .route("/api/compile/snippet", post(compiler::api_compile_snippet))
        .route("/api/compile/cancel", post(compiler::api_compile_cancel))
        .route("/api/synctex/forward", post(synctex::api_synctex_forward))
        .route("/api/synctex/reverse", post(synctex::api_synctex_reverse))
        .route("/api/pdf/info", get(compiler::api_pdf_info))
        .route("/api/pdf", get(compiler::api_pdf))
        .route("/api/pdf/reveal", post(compiler::api_pdf_reveal))
        .route("/api/build/clean", post(compiler::api_build_clean))
        .route(
            "/api/snapshots",
            get(studio::api_snapshots_list)
                .post(studio::api_snapshots_create)
                .delete(studio::api_snapshots_delete),
        )
        .route("/api/snapshots/detail", get(studio::api_snapshots_detail))
        .route("/api/snapshots/file", get(studio::api_snapshots_file))
        .route("/api/snapshots/restore", post(studio::api_snapshots_restore))
        .route("/api/refactor/rename", post(studio::api_refactor_rename))
        .route("/api/export/flatten", post(studio::api_export_flatten))
        .route("/api/export/bundle", get(studio::api_export_bundle))
        .layer(DefaultBodyLimit::max(6 * 1024 * 1024))
        .layer(middleware::from_fn(request_guard))
        .with_state(state);

    api.fallback_service(static_service)
        .layer(middleware::from_fn(static_cache_headers))
}

pub async fn start_http_server(
    state: Arc<AppState>,
    port: u16,
) -> Result<(SocketAddr, tokio::task::JoinHandle<()>), std::io::Error> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let router = build_router(state);
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((bound, handle))
}
