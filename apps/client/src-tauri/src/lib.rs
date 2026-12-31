//! 狌狌 Tauri 入口。
//! dragDropEnabled=false（tauri.conf.json）：Windows 上原生 OLE 拖放会吞掉
//! 页内 HTML5 DnD、块拖拽排序全失效；文件拖入路径 M1 用 Pointer Events
//! 自研方案解决（见 docs/research-tech-stack.md 拖拽节）。

mod markdown;
mod mcp;
mod mcp_client;
mod storage;
mod store_core;

use std::sync::Mutex;
use storage::DbState;
use tauri::Manager;

/// 本地 MCP stdio 服务（`xingxing mcp`），直连本地 SQLite，不起 GUI。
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
            app.manage(DbState(Mutex::new(conn), info));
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
            storage::restart_app,
            mcp_client::mcp_stdio,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
