//! 迷谷 Tauri 入口。
//! dragDropEnabled=false（tauri.conf.json）：Windows 上原生 OLE 拖放会吞掉
//! 页内 HTML5 DnD、块拖拽排序全失效；文件拖入路径 M1 用 Pointer Events
//! 自研方案解决（见 docs/research-tech-stack.md 拖拽节）。

mod legacy_import;
mod markdown;
mod mcp;
mod mcp_client;
mod storage;
mod store_core;

use std::sync::Mutex;
use storage::{DbState, WriteGate};
use tauri::Manager;

/// 本地 MCP stdio 服务（`migu mcp`），直连本地 SQLite，不起 GUI。

/// 系统代理 + 绕过列表。绕过列表必须随代理一起读：只读代理地址会把
/// 本应直连的域名（系统 ExceptionsList 命中项）强制塞进代理，代理
/// 出口到不了即整条失败（v0.1.4 智谱测试连接真机实锤）。
#[derive(serde::Serialize)]
struct SystemProxy {
    url: String,
    #[serde(rename = "noProxy")]
    no_proxy: String,
}

/// 读系统代理：环境变量优先；macOS 再查系统偏好（scutil --proxy，
/// 含 ExceptionsList 绕过列表）。Tauri http 插件的 reqwest 不读系统
/// 代理，前端据此显式传 proxy 选项并做绕过判定/失败换路。
#[tauri::command]
fn get_system_proxy() -> Option<SystemProxy> {
    let env_no_proxy = ["NO_PROXY", "no_proxy"]
        .iter()
        .find_map(|k| std::env::var(k).ok())
        .map(|v| v.trim().to_string())
        .unwrap_or_default();
    for k in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(v) = std::env::var(k) {
            let v = v.trim().to_string();
            if !v.is_empty() {
                return Some(SystemProxy { url: v, no_proxy: env_no_proxy });
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("scutil").arg("--proxy").output() {
            let text = String::from_utf8_lossy(&out.stdout);
            let get = |key: &str| -> Option<String> {
                text.lines().find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim() == key { Some(v.trim().to_string()) } else { None }
                })
            };
            // ExceptionsList : <array> { 0 : *.local  1 : 169.254/16 ... }
            let mut exceptions: Vec<String> = Vec::new();
            let mut in_list = false;
            for line in text.lines() {
                let t = line.trim();
                if t.starts_with("ExceptionsList") { in_list = true; continue; }
                if in_list {
                    if t.starts_with('}') { break; }
                    if let Some((_, v)) = t.split_once(':') {
                        let v = v.trim();
                        if !v.is_empty() { exceptions.push(v.to_string()); }
                    }
                }
            }
            let no_proxy = [env_no_proxy.as_str(), &exceptions.join(",")]
                .iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(",");
            for (enable, host, port) in [
                ("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
                ("HTTPEnable", "HTTPProxy", "HTTPPort"),
                ("SOCKSEnable", "SOCKSProxy", "SOCKSPort"),
            ] {
                if get(enable).as_deref() == Some("1") {
                    if let (Some(h), Some(p)) = (get(host), get(port)) {
                        let scheme = if enable.starts_with("SOCKS") { "socks5" } else { "http" };
                        return Some(SystemProxy {
                            url: format!("{scheme}://{h}:{p}"),
                            no_proxy,
                        });
                    }
                }
            }
        }
    }
    None
}

pub fn run_mcp(args: &[String]) -> i32 {
    mcp::run_stdio(args)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let info = storage::resolve_data_dir(app.handle())
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            let conn = storage::open_db(&info)
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            let gate = WriteGate::default();
            gate.read_only.store(
                info.read_only_fallback,
                std::sync::atomic::Ordering::SeqCst,
            );
            app.manage(DbState(Mutex::new(conn), info, gate));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            storage::get_workspace,
            storage::create_workspace,
            storage::update_workspace,
            storage::list_pages,
            storage::create_page,
            storage::update_page,
            storage::purge_page,
            storage::get_page_doc,
            storage::save_page_doc,
            storage::save_page_doc_delta,
            storage::index_page,
            storage::remove_page_index,
            storage::search_index_count,
            storage::search_pages,
            storage::get_backlinks,
            storage::get_database,
            storage::save_database_def,
            storage::create_row,
            storage::update_row_values,
            storage::reorder_rows,
            storage::list_versions,
            storage::get_version,
            storage::create_version,
            storage::list_templates,
            storage::save_template,
            storage::delete_template,
            storage::list_comments,
            storage::create_comment,
            storage::reply_comment,
            storage::resolve_thread,
            storage::delete_comment,
            storage::put_attachment,
            storage::get_attachment,
            storage::get_attachment_record,
            storage::list_attachment_records,
            storage::put_attachment_record,
            storage::delete_attachment_bytes,
            storage::list_annotations,
            storage::create_annotation,
            storage::update_annotation,
            storage::delete_annotation,
            storage::list_board_elements,
            storage::upsert_board_elements,
            storage::delete_board_elements,
            storage::storage_stats,
            storage::storage_cleanup,
            storage::get_data_location,
            storage::confirm_default_data_location,
            storage::set_data_location,
            storage::import_legacy_data,
            storage::decline_home_migration,
            storage::save_export_file,
            storage::restart_app,
            mcp_client::mcp_stdio,
            get_system_proxy,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
