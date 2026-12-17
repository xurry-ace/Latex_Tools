#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod analysis;
mod build_cache;
mod compiler;
mod diagnostics;
mod files;
mod http;
mod server;
mod state;
mod studio;
mod synctex;
mod templates;

use state::AppState;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{atomic::Ordering, Arc, Mutex},
};
use tauri::{webview::DownloadEvent, Manager, WebviewUrl, WebviewWindowBuilder};

/// The desktop window always uses this port when it is free. localStorage belongs to an origin, port included:
/// with a random port every launch started with no recent projects, no theme and no remembered cursor.
const DESKTOP_PORT: u16 = 38217;

fn resolve_dist_dir(resource_dir: Option<PathBuf>) -> PathBuf {
    if let Ok(env_dir) = std::env::var("YANTAI_DIST_DIR") {
        let p = PathBuf::from(env_dir);
        if p.join("index.html").exists() {
            return p;
        }
    }
    if let Some(res) = resource_dir {
        for bundled in [res.join("dist"), res.join("_up_").join("dist")] {
            if bundled.join("index.html").exists() {
                return bundled;
            }
        }
    }
    let cwd_dist = std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join("dist");
    if cwd_dist.join("index.html").exists() {
        return cwd_dist;
    }
    PathBuf::from("../dist")
}

fn desktop_port() -> u16 {
    std::env::var("YANTAI_DESKTOP_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(DESKTOP_PORT)
}

/// Stops the running engine group and exits: no TeX process may keep writing into `.latex-tools/build/` after
/// the server is gone.
fn shutdown(state: &AppState, code: i32) -> ! {
    state.shutting_down.store(true, Ordering::SeqCst);
    compiler::kill_running_engine(state);
    std::process::exit(code);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Headless server mode (`--server [--port 3210]`) for the browser and the automated tests.
    if args.iter().any(|a| a == "--server") {
        let port = args
            .windows(2)
            .find(|w| w[0] == "--port")
            .and_then(|w| w[1].parse::<u16>().ok())
            .or_else(|| std::env::var("PORT").ok().and_then(|p| p.parse().ok()))
            .unwrap_or(3210);
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        rt.block_on(async move {
            let state = AppState::new(resolve_dist_dir(None));
            let (bound, _handle) = server::start_http_server(state.clone(), port).await.expect("bind local Rust server");
            println!("砚台已启动：http://{bound}");
            use tokio::signal::unix::{signal, SignalKind};
            let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
            let mut int = signal(SignalKind::interrupt()).expect("SIGINT handler");
            let name = tokio::select! {
                _ = term.recv() => "SIGTERM",
                _ = int.recv() => "SIGINT",
            };
            println!("\n砚台已停止（{name}）");
            shutdown(&state, 0);
        });
        return;
    }

    // Native desktop window.
    let rt = Arc::new(tokio::runtime::Runtime::new().expect("tokio runtime"));
    let rt_setup = rt.clone();
    tauri::Builder::default()
        .setup(move |app| {
            let dist_dir = resolve_dist_dir(app.path().resource_dir().ok());
            let app_state = AppState::new(dist_dir);
            let state_for_exit = app_state.clone();
            // A second copy of the app, or anything else on the port, falls back to a free one: the window still
            // works, it only starts without the remembered preferences of the usual origin.
            let (bound, _handle) = rt_setup
                .block_on(async {
                    match server::start_http_server(app_state.clone(), desktop_port()).await {
                        Ok(started) => Ok(started),
                        Err(_) => server::start_http_server(app_state, 0).await,
                    }
                })
                .expect("start embedded Rust server");

            let base = format!("http://{bound}");
            let url: tauri::Url = base.parse().expect("valid local url");
            let downloads: Arc<Mutex<HashMap<String, PathBuf>>> = Arc::new(Mutex::new(HashMap::new()));
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("砚台 · LaTeX 写作台")
                .inner_size(1400.0, 900.0)
                .min_inner_size(960.0, 620.0)
                .center()
                // WKWebView cancels every `<a download>` unless the app handles downloads. Exports land in
                // ~/Downloads (wry picks a free name there) and Finder shows the finished file.
                .on_download(move |_webview, event| {
                    match event {
                        DownloadEvent::Requested { url, destination } => {
                            if let Ok(mut map) = downloads.lock() {
                                map.insert(url.to_string(), destination.clone());
                            }
                        }
                        DownloadEvent::Finished { url, path, success } => {
                            let saved = path.or_else(|| downloads.lock().ok().and_then(|mut map| map.remove(url.as_str())));
                            if let (true, Some(saved)) = (success, saved) {
                                let _ = std::process::Command::new("open").arg("-R").arg(saved).spawn();
                            }
                        }
                        _ => {}
                    }
                    true
                })
                // `target="_blank"` links (the ↗ PDF button) open in the default browser or viewer instead of
                // silently doing nothing; only web addresses are handed to the system.
                .on_new_window(move |url, _features| {
                    if matches!(url.scheme(), "http" | "https") {
                        let _ = std::process::Command::new("open").arg(url.as_str()).spawn();
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;

            if let Some(win) = app.get_webview_window("main") {
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::Destroyed = event {
                        compiler::kill_running_engine(&state_for_exit);
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running 砚台 desktop app");
}
