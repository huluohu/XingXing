//! 本地存储：rusqlite 自写 Tauri command，镜像 packages/core 的 Storage 接口。
//!
//! 铁律（docs/research-tech-stack.md）：
//! - 不用 tauri-plugin-sql（连接池无事务原语，多表原子写会锁库）；
//!   单写连接 Mutex 串行 + WAL，迁移用 user_version。
//! - bundled SQLite（FTS5 版本锁死自己手里），不用系统版。
//! - 中文搜索走应用层预分词写入 unicode61 FTS5 表（M1 实现分词），
//!   M0 只建表预留。
//! - ID 本地生成全局唯一；同步状态是工作区属性，不分裂命名空间。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

pub struct DbState(pub Mutex<Connection>);

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub sync_state: String, // "local" | "linked"
    pub server_url: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PageMeta {
    pub id: String,
    pub workspace_id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    pub sort_order: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PageDoc {
    pub page_id: String,
    /// BlockNote 文档 JSON（结构化快照，搜索/导出/分享查这一层）
    pub content: serde_json::Value,
    /// Y.Doc 状态 base64，M2 启用；M0 为 None
    pub yjs_state: Option<String>,
    pub updated_at: i64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 打开数据库并跑迁移。路径运行时解析，禁止持久化绝对路径。
pub fn open_db(app: &AppHandle) -> Result<Connection, String> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create data dir: {e}"))?;
    let conn = Connection::open(dir.join("xingxing.db"))
        .map_err(|e| format!("open sqlite: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;",
    )
    .map_err(|e| format!("pragma: {e}"))?;
    migrate(&conn)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("user_version: {e}"))?;
    if version < 1 {
        conn.execute_batch(
            "BEGIN;
             CREATE TABLE workspaces (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 sync_state TEXT NOT NULL DEFAULT 'local',
                 server_url TEXT
             );
             CREATE TABLE pages (
                 id TEXT PRIMARY KEY,
                 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
                 parent_id TEXT REFERENCES pages(id),
                 title TEXT NOT NULL DEFAULT '',
                 icon TEXT,
                 sort_order REAL NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 deleted_at INTEGER
             );
             CREATE INDEX idx_pages_workspace ON pages(workspace_id);
             CREATE INDEX idx_pages_parent ON pages(parent_id);
             CREATE TABLE page_docs (
                 page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 content_json TEXT NOT NULL,
                 yjs_state TEXT,
                 updated_at INTEGER NOT NULL
             );
             -- 中文全文搜索预留：应用层预分词（jieba 搜索模式 + 汉字 bigram）
             -- 后以空格分隔写入，unicode61 只负责切分；M1 接入分词与索引维护。
             CREATE VIRTUAL TABLE pages_fts USING fts5(
                 page_id UNINDEXED,
                 title,
                 body,
                 tokenize = 'unicode61'
             );
             -- 同步队列预留（M2）：离线变更上行对账
             CREATE TABLE sync_queue (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 workspace_id TEXT NOT NULL,
                 entity TEXT NOT NULL,
                 entity_id TEXT NOT NULL,
                 op TEXT NOT NULL,
                 payload_json TEXT,
                 created_at INTEGER NOT NULL
             );
             PRAGMA user_version = 1;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v1: {e}"))?;
    }
    Ok(())
}

fn row_to_workspace(row: &rusqlite::Row) -> rusqlite::Result<Workspace> {
    Ok(Workspace {
        id: row.get("id")?,
        name: row.get("name")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        sync_state: row.get("sync_state")?,
        server_url: row.get("server_url")?,
    })
}

fn row_to_page(row: &rusqlite::Row) -> rusqlite::Result<PageMeta> {
    Ok(PageMeta {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        parent_id: row.get("parent_id")?,
        title: row.get("title")?,
        icon: row.get("icon")?,
        sort_order: row.get("sort_order")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        deleted_at: row.get("deleted_at")?,
    })
}

type CmdResult<T> = Result<T, String>;

fn lock<'a>(state: &'a State<'_, DbState>) -> CmdResult<std::sync::MutexGuard<'a, Connection>> {
    state.0.lock().map_err(|_| "db lock poisoned".to_string())
}

#[tauri::command]
pub fn get_workspace(state: State<'_, DbState>) -> CmdResult<Option<Workspace>> {
    let conn = lock(&state)?;
    conn.query_row("SELECT * FROM workspaces LIMIT 1", [], row_to_workspace)
        .optional()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_workspace(state: State<'_, DbState>, name: String) -> CmdResult<Workspace> {
    let conn = lock(&state)?;
    let now = now_ms();
    let ws = Workspace {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        created_at: now,
        updated_at: now,
        sync_state: "local".to_string(),
        server_url: None,
    };
    conn.execute(
        "INSERT INTO workspaces (id, name, created_at, updated_at, sync_state, server_url)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![ws.id, ws.name, ws.created_at, ws.updated_at, ws.sync_state, ws.server_url],
    )
    .map_err(|e| e.to_string())?;
    Ok(ws)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatch {
    pub name: Option<String>,
    pub sync_state: Option<String>,
    pub server_url: Option<Option<String>>,
}

#[tauri::command]
pub fn update_workspace(state: State<'_, DbState>, patch: WorkspacePatch) -> CmdResult<()> {
    let conn = lock(&state)?;
    let ws: Option<Workspace> = conn
        .query_row("SELECT * FROM workspaces LIMIT 1", [], row_to_workspace)
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut ws) = ws else { return Ok(()) };
    if let Some(name) = patch.name {
        ws.name = name;
    }
    if let Some(sync_state) = patch.sync_state {
        ws.sync_state = sync_state;
    }
    if let Some(server_url) = patch.server_url {
        ws.server_url = server_url;
    }
    conn.execute(
        "UPDATE workspaces SET name = ?1, sync_state = ?2, server_url = ?3, updated_at = ?4
         WHERE id = ?5",
        params![ws.name, ws.sync_state, ws.server_url, now_ms(), ws.id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn list_pages(state: State<'_, DbState>, workspace_id: String) -> CmdResult<Vec<PageMeta>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare("SELECT * FROM pages WHERE workspace_id = ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![workspace_id], row_to_page)
        .map_err(|e| e.to_string())?;
    let mut pages = Vec::new();
    for row in rows {
        pages.push(row.map_err(|e| e.to_string())?);
    }
    Ok(pages)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePageInput {
    pub workspace_id: String,
    pub parent_id: Option<String>,
    pub title: Option<String>,
}

#[tauri::command]
pub fn create_page(state: State<'_, DbState>, input: CreatePageInput) -> CmdResult<PageMeta> {
    let conn = lock(&state)?;
    let max_order: Option<f64> = conn
        .query_row(
            "SELECT MAX(sort_order) FROM pages
             WHERE workspace_id = ?1 AND parent_id IS ?2 AND deleted_at IS NULL",
            params![input.workspace_id, input.parent_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    let page = PageMeta {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id: input.workspace_id,
        parent_id: input.parent_id,
        title: input.title.unwrap_or_default(),
        icon: None,
        sort_order: max_order.map(|m| m + 1.0).unwrap_or(0.0),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    conn.execute(
        "INSERT INTO pages (id, workspace_id, parent_id, title, icon, sort_order,
                            created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            page.id,
            page.workspace_id,
            page.parent_id,
            page.title,
            page.icon,
            page.sort_order,
            page.created_at,
            page.updated_at,
            page.deleted_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(page)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePatch {
    pub title: Option<String>,
    pub icon: Option<Option<String>>,
    pub parent_id: Option<Option<String>>,
    pub sort_order: Option<f64>,
    pub deleted_at: Option<Option<i64>>,
}

#[tauri::command]
pub fn update_page(state: State<'_, DbState>, id: String, patch: PagePatch) -> CmdResult<()> {
    let conn = lock(&state)?;
    let page: Option<PageMeta> = conn
        .query_row("SELECT * FROM pages WHERE id = ?1", params![id], row_to_page)
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut page) = page else { return Ok(()) };
    if let Some(title) = patch.title {
        page.title = title;
    }
    if let Some(icon) = patch.icon {
        page.icon = icon;
    }
    if let Some(parent_id) = patch.parent_id {
        page.parent_id = parent_id;
    }
    if let Some(sort_order) = patch.sort_order {
        page.sort_order = sort_order;
    }
    if let Some(deleted_at) = patch.deleted_at {
        page.deleted_at = deleted_at;
    }
    conn.execute(
        "UPDATE pages SET title = ?1, icon = ?2, parent_id = ?3, sort_order = ?4,
                          deleted_at = ?5, updated_at = ?6
         WHERE id = ?7",
        params![
            page.title,
            page.icon,
            page.parent_id,
            page.sort_order,
            page.deleted_at,
            now_ms(),
            page.id
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn purge_page(state: State<'_, DbState>, id: String) -> CmdResult<()> {
    let mut conn = lock(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM page_docs WHERE page_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pages WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_page_doc(state: State<'_, DbState>, page_id: String) -> CmdResult<Option<PageDoc>> {
    let conn = lock(&state)?;
    let row: Option<(String, Option<String>, i64)> = conn
        .query_row(
            "SELECT content_json, yjs_state, updated_at FROM page_docs WHERE page_id = ?1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        None => Ok(None),
        Some((content_json, yjs_state, updated_at)) => Ok(Some(PageDoc {
            page_id,
            content: serde_json::from_str(&content_json).unwrap_or(serde_json::Value::Null),
            yjs_state,
            updated_at,
        })),
    }
}

#[tauri::command]
pub fn save_page_doc(state: State<'_, DbState>, doc: PageDoc) -> CmdResult<()> {
    let conn = lock(&state)?;
    let content_json = serde_json::to_string(&doc.content).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO page_docs (page_id, content_json, yjs_state, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(page_id) DO UPDATE SET
             content_json = excluded.content_json,
             yjs_state = excluded.yjs_state,
             updated_at = excluded.updated_at",
        params![doc.page_id, content_json, doc.yjs_state, doc.updated_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
