#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod analysis;
mod build_cache;
mod compiler;
mod files;
mod server;
mod state;
mod studio;
mod synctex;

use state::AppState;
use std::path::PathBuf;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn resolve_dist_dir(resource_dir: Option<PathBuf>) -> PathBuf {
    if let Ok(env_dir) = std::env::var("YANTAI_DIST_DIR") {
        let p = PathBuf::from(env_dir);
        if p.join("index.html").exists() {
            return p;
        }
    }
    if let Some(res) = resource_dir {
        let bundled = res.join("dist");
        if bundled.join("index.html").exists() {
            return bundled;
        }
        let bundled_up = res.join("_up_").join("dist");
        if bundled_up.join("index.html").exists() {
            return bundled_up;
        }
    }
    let cwd_dist = std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("dist");
    if cwd_dist.join("index.html").exists() {
        return cwd_dist;
    }
    PathBuf::from("../dist")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // Headless CLI server mode (`--server [--port 3210]`) for browser use & automated testing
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
            let (bound, handle) = server::start_http_server(state.clone(), port)
                .await
                .expect("bind local Rust server");
            println!("砚台 Rust 本地服务已启动：http://{bound}");
            let _ = tokio::signal::ctrl_c().await;
            if let Some(job) = state.compile_job.lock().await.as_ref() {
                compiler::kill_process_group(
                    job.child_pid.load(std::sync::atomic::Ordering::SeqCst),
                );
            }
            handle.abort();
        });
        return;
    }

    // Native Tauri 2 desktop application mode
    let rt = std::sync::Arc::new(tokio::runtime::Runtime::new().expect("tokio runtime"));
    let rt_setup = rt.clone();

    tauri::Builder::default()
        .setup(move |app| {
            let res_dir = app.path().resource_dir().ok();
            let dist_dir = resolve_dist_dir(res_dir);
            let app_state = AppState::new(dist_dir);
            let state_for_exit = app_state.clone();
            let (bound, _handle) = rt_setup
                .block_on(server::start_http_server(app_state, 0))
                .expect("start embedded Rust server");

            let url: tauri::Url = format!("http://{bound}").parse().expect("valid local url");
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("砚台 · LaTeX 写作台")
                .inner_size(1400.0, 900.0)
                .min_inner_size(960.0, 620.0)
                .center()
                .build()?;

            // Ensure any running Tectonic process group is terminated cleanly on window close
            if let Some(win) = app.get_webview_window("main") {
                let rt_close = rt_setup.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::Destroyed = event {
                        let st = state_for_exit.clone();
                        rt_close.block_on(async move {
                            if let Some(job) = st.compile_job.lock().await.as_ref() {
                                compiler::kill_process_group(
                                    job.child_pid.load(std::sync::atomic::Ordering::SeqCst),
                                );
                            }
                        });
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running 砚台 desktop app");
}
