//! 本地存储：rusqlite 自写 Tauri command，镜像 packages/core 的 Storage 接口。
//!
//! 铁律（docs/research-tech-stack.md）：
//! - 不用 tauri-plugin-sql（连接池无事务原语，多表原子写会锁库）；
//!   单写连接 Mutex 串行 + WAL，迁移用 user_version。
//! - bundled SQLite（FTS5 版本锁死自己手里），不用系统版。
//! - 中文搜索走应用层预分词（TS search/core：汉字 bigram+unigram、拼音）
//!   写入 unicode61 FTS5 表；search_meta 存原文与拼音供摘要/拼音扫描。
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
    /// "page" | "database" | "row"（M1b；行页不进侧栏树）
    pub kind: String,
    /// 行页所属数据库页 id（M1b）
    pub database_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    /// 封面：preset:<id> 或 data URL（M1a）
    pub cover: Option<String>,
    /// 标签 JSON 数组（M1a）
    pub tags: Vec<String>,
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
    if version < 2 {
        conn.execute_batch(
            "BEGIN;
             -- 搜索单页记录：原文纯文本（摘要）+ 拼音全拼/首字母（子串扫描）
             CREATE TABLE search_meta (
                 page_id TEXT PRIMARY KEY,
                 title TEXT NOT NULL DEFAULT '',
                 icon TEXT,
                 body_text TEXT NOT NULL DEFAULT '',
                 title_pinyin TEXT NOT NULL DEFAULT '',
                 title_initials TEXT NOT NULL DEFAULT '',
                 body_initials TEXT NOT NULL DEFAULT '',
                 updated_at INTEGER NOT NULL DEFAULT 0
             );
             PRAGMA user_version = 2;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v2: {e}"))?;
    }
    if version < 3 {
        conn.execute_batch(
            "BEGIN;
             -- M1a：封面/标签 + 双链关系表（保存时从文档提取维护）
             ALTER TABLE pages ADD COLUMN cover TEXT;
             ALTER TABLE pages ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
             CREATE TABLE page_links (
                 source_id TEXT NOT NULL,
                 target_id TEXT NOT NULL,
                 context TEXT NOT NULL DEFAULT '',
                 PRIMARY KEY (source_id, target_id, context)
             );
             CREATE INDEX idx_page_links_target ON page_links(target_id);
             CREATE INDEX idx_page_links_source ON page_links(source_id);
             PRAGMA user_version = 3;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v3: {e}"))?;
    }
    if version < 4 {
        conn.execute_batch(
            "BEGIN;
             -- M1b 数据库：页面种类/所属库 + 定义（列/选项/视图状态 JSON）
             -- + 行属性值（values_json，sort_order 手动排序）
             ALTER TABLE pages ADD COLUMN kind TEXT NOT NULL DEFAULT 'page';
             ALTER TABLE pages ADD COLUMN database_id TEXT;
             CREATE TABLE databases (
                 page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 def_json TEXT NOT NULL
             );
             CREATE TABLE row_values (
                 row_page_id TEXT PRIMARY KEY REFERENCES pages(id),
                 database_id TEXT NOT NULL,
                 values_json TEXT NOT NULL DEFAULT '{}',
                 sort_order REAL NOT NULL DEFAULT 0
             );
             CREATE INDEX idx_row_values_database ON row_values(database_id);
             PRAGMA user_version = 4;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v4: {e}"))?;
    }
    if version < 5 {
        conn.execute_batch(
            "BEGIN;
             -- M1c 版本历史：快照含内容 JSON，保存时节流打版，每页留 50 版
             CREATE TABLE page_versions (
                 id TEXT PRIMARY KEY,
                 page_id TEXT NOT NULL REFERENCES pages(id),
                 title TEXT NOT NULL DEFAULT '',
                 chars INTEGER NOT NULL DEFAULT 0,
                 content_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             CREATE INDEX idx_page_versions_page ON page_versions(page_id, created_at DESC);
             -- M1c 用户模板（内置模板在前端，不落库）
             CREATE TABLE templates (
                 id TEXT PRIMARY KEY,
                 name TEXT NOT NULL,
                 icon TEXT,
                 content_json TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             PRAGMA user_version = 5;
             COMMIT;",
        )
        .map_err(|e| format!("migrate v5: {e}"))?;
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
        kind: row.get("kind")?,
        database_id: row.get("database_id")?,
        title: row.get("title")?,
        icon: row.get("icon")?,
        cover: row.get("cover")?,
        tags: {
            let raw: String = row.get("tags_json")?;
            serde_json::from_str(&raw).unwrap_or_default()
        },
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
    pub kind: Option<String>,
}

/// 新建数据库默认定义，与 core defaultDatabaseDef 同形（状态单选+日期）。
fn default_database_def(page_id: &str) -> serde_json::Value {
    let uid = || uuid::Uuid::new_v4().to_string();
    serde_json::json!({
        "pageId": page_id,
        "titleWidth": 300,
        "properties": [
            {
                "id": uid(), "name": "状态", "type": "select",
                "width": 160, "hidden": false,
                "options": [
                    { "id": uid(), "name": "未开始", "color": "gray" },
                    { "id": uid(), "name": "进行中", "color": "blue" },
                    { "id": uid(), "name": "已完成", "color": "green" }
                ]
            },
            { "id": uid(), "name": "日期", "type": "date", "width": 160, "hidden": false }
        ],
        "filters": [],
        "sorts": [],
        "groupBy": null
    })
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
        kind: input.kind.unwrap_or_else(|| "page".to_string()),
        database_id: None,
        title: input.title.unwrap_or_default(),
        icon: None,
        cover: None,
        tags: Vec::new(),
        sort_order: max_order.map(|m| m + 1.0).unwrap_or(0.0),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    conn.execute(
        "INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title,
                            icon, cover, tags_json, sort_order, created_at,
                            updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            page.id,
            page.workspace_id,
            page.parent_id,
            page.kind,
            page.database_id,
            page.title,
            page.icon,
            page.cover,
            serde_json::to_string(&page.tags).unwrap_or_else(|_| "[]".to_string()),
            page.sort_order,
            page.created_at,
            page.updated_at,
            page.deleted_at
        ],
    )
    .map_err(|e| e.to_string())?;
    if page.kind == "database" {
        conn.execute(
            "INSERT INTO databases (page_id, def_json) VALUES (?1, ?2)",
            params![page.id, default_database_def(&page.id).to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(page)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePatch {
    pub title: Option<String>,
    pub icon: Option<Option<String>>,
    pub cover: Option<Option<String>>,
    pub tags: Option<Vec<String>>,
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
    if let Some(cover) = patch.cover {
        page.cover = cover;
    }
    if let Some(tags) = patch.tags {
        page.tags = tags;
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
        "UPDATE pages SET title = ?1, icon = ?2, cover = ?3, tags_json = ?4,
                          parent_id = ?5, sort_order = ?6, deleted_at = ?7,
                          updated_at = ?8
         WHERE id = ?9",
        params![
            page.title,
            page.icon,
            page.cover,
            serde_json::to_string(&page.tags).unwrap_or_else(|_| "[]".to_string()),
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
    tx.execute("DELETE FROM search_meta WHERE page_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM page_links WHERE source_id = ?1 OR target_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM databases WHERE page_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM row_values WHERE row_page_id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM page_versions WHERE page_id = ?1", params![id])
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

/// 从 BlockNote 文档 JSON 提取双链（pageLink 内联内容），
/// 与 TS links.ts 同规则：存 pageId，context 占位符 \u{1} 查询时替换标题。
fn extract_links(content: &serde_json::Value) -> Vec<(String, String)> {
    fn inline_text(content: &serde_json::Value) -> String {
        let mut out = String::new();
        if let Some(items) = content.as_array() {
            for item in items {
                match item.get("type").and_then(|t| t.as_str()) {
                    Some("pageLink") => out.push('\u{1}'),
                    _ => {
                        if let Some(text) = item.get("text").and_then(|t| t.as_str()) {
                            out.push_str(text);
                        } else if let Some(inner) = item.get("content") {
                            out.push_str(&inline_text(inner));
                        }
                    }
                }
            }
        }
        out
    }
    fn collect(
        content: &serde_json::Value,
        context: &str,
        out: &mut Vec<(String, String)>,
    ) {
        if let Some(items) = content.as_array() {
            for item in items {
                if item.get("type").and_then(|t| t.as_str()) == Some("pageLink") {
                    if let Some(page_id) = item
                        .get("props")
                        .and_then(|p| p.get("pageId"))
                        .and_then(|v| v.as_str())
                    {
                        if !page_id.is_empty() {
                            out.push((page_id.to_string(), context.to_string()));
                        }
                    }
                } else if let Some(inner) = item.get("content") {
                    collect(inner, context, out);
                }
            }
        }
    }
    fn walk(list: &serde_json::Value, out: &mut Vec<(String, String)>) {
        if let Some(blocks) = list.as_array() {
            for block in blocks {
                if let Some(content) = block.get("content") {
                    if content.is_array() {
                        let context = inline_text(content).trim().to_string();
                        collect(content, &context, out);
                    }
                }
                if let Some(children) = block.get("children") {
                    walk(children, out);
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(content, &mut out);
    out.sort();
    out.dedup();
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub snippet: String,
    pub updated_at: i64,
}

#[tauri::command]
pub fn get_backlinks(state: State<'_, DbState>, page_id: String) -> CmdResult<Vec<Backlink>> {
    let conn = lock(&state)?;
    let target_title: String = conn
        .query_row(
            "SELECT title FROM pages WHERE id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let target_title = if target_title.is_empty() {
        "无标题".to_string()
    } else {
        target_title
    };
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.title, p.icon, l.context, p.updated_at
             FROM page_links l JOIN pages p ON p.id = l.source_id
             WHERE l.target_id = ?1 AND l.source_id != ?1
               AND p.deleted_at IS NULL
             ORDER BY p.updated_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        let (id, title, icon, context, updated_at) = row.map_err(|e| e.to_string())?;
        if !seen.insert(id.clone()) {
            continue;
        }
        out.push(Backlink {
            page_id: id,
            title,
            icon,
            snippet: context.replace('\u{1}', &target_title),
            updated_at,
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn save_page_doc(state: State<'_, DbState>, doc: PageDoc) -> CmdResult<()> {
    let mut conn = lock(&state)?;
    let content_json = serde_json::to_string(&doc.content).map_err(|e| e.to_string())?;
    let links = extract_links(&doc.content);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO page_docs (page_id, content_json, yjs_state, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(page_id) DO UPDATE SET
             content_json = excluded.content_json,
             yjs_state = excluded.yjs_state,
             updated_at = excluded.updated_at",
        params![doc.page_id, content_json, doc.yjs_state, doc.updated_at],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM page_links WHERE source_id = ?1",
        params![doc.page_id],
    )
    .map_err(|e| e.to_string())?;
    for (target_id, context) in links {
        tx.execute(
            "INSERT OR IGNORE INTO page_links (source_id, target_id, context)
             VALUES (?1, ?2, ?3)",
            params![doc.page_id, target_id, context],
        )
        .map_err(|e| e.to_string())?;
    }
    // M1c 节流快照（与 IndexedDB 实现同规则）
    maybe_snapshot(&tx, &doc.page_id, &doc.content)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------- 本地搜索（FTS5 预分词镜像） ---------- */

/// TS 侧算好的单页索引记录（分词/拼音双端共用 search/core 规则）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexRecord {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub body_text: String,
    pub title_pinyin: String,
    pub title_initials: String,
    pub body_initials: String,
    /// 预分词文本（空格分隔、保留词频），写 FTS5 unicode61 表
    pub segmented_title: String,
    pub segmented_body: String,
    pub updated_at: i64,
}

#[tauri::command]
pub fn index_page(state: State<'_, DbState>, record: SearchIndexRecord) -> CmdResult<()> {
    let mut conn = lock(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO search_meta (page_id, title, icon, body_text, title_pinyin,
                                  title_initials, body_initials, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(page_id) DO UPDATE SET
             title = excluded.title, icon = excluded.icon,
             body_text = excluded.body_text, title_pinyin = excluded.title_pinyin,
             title_initials = excluded.title_initials,
             body_initials = excluded.body_initials,
             updated_at = excluded.updated_at",
        params![
            record.page_id,
            record.title,
            record.icon,
            record.body_text,
            record.title_pinyin,
            record.title_initials,
            record.body_initials,
            record.updated_at
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM pages_fts WHERE page_id = ?1",
        params![record.page_id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO pages_fts (page_id, title, body) VALUES (?1, ?2, ?3)",
        params![record.page_id, record.segmented_title, record.segmented_body],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn remove_page_index(state: State<'_, DbState>, page_id: String) -> CmdResult<()> {
    let mut conn = lock(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM pages_fts WHERE page_id = ?1", params![page_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM search_meta WHERE page_id = ?1", params![page_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn search_index_count(state: State<'_, DbState>) -> CmdResult<i64> {
    let conn = lock(&state)?;
    conn.query_row("SELECT COUNT(*) FROM search_meta", [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchInput {
    pub terms: Vec<String>,
    pub prefix_terms: Vec<String>,
    pub phrases: Vec<String>,
    pub pinyin: Option<String>,
    pub limit: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRow {
    pub page_id: String,
    pub title: String,
    pub icon: Option<String>,
    pub score: f64,
    pub body_text: String,
}

/// FTS MATCH（bm25 标题列权重 10）+ 短语/拼音加分，与 Web 端同一套权重口径。
#[tauri::command]
pub fn search_pages(state: State<'_, DbState>, input: SearchInput) -> CmdResult<Vec<SearchRow>> {
    let conn = lock(&state)?;
    let mut scores: std::collections::HashMap<String, f64> = std::collections::HashMap::new();

    let mut match_parts: Vec<String> = Vec::new();
    for term in &input.terms {
        match_parts.push(format!("\"{}\"", term.replace('"', "")));
    }
    for prefix in &input.prefix_terms {
        match_parts.push(format!("\"{}\"*", prefix.replace('"', "")));
    }
    if !match_parts.is_empty() {
        let match_expr = match_parts.join(" OR ");
        let mut stmt = conn
            .prepare(
                "SELECT page_id, bm25(pages_fts, 0.0, 10.0, 1.0) AS rank
                 FROM pages_fts WHERE pages_fts MATCH ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![match_expr], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (page_id, rank) = row.map_err(|e| e.to_string())?;
            // bm25 越小越相关（负值），取负作正分
            *scores.entry(page_id).or_insert(0.0) += -rank;
        }
    }

    // 短语/拼音加分：扫 search_meta（标题权重远高于正文，与 Web bonusScore 一致）
    let mut stmt = conn
        .prepare(
            "SELECT page_id, title, body_text, title_pinyin, title_initials,
                    body_initials FROM search_meta",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (page_id, title, body, t_py, t_init, b_init) =
            row.map_err(|e| e.to_string())?;
        let mut bonus = 0.0;
        let title_l = title.to_lowercase();
        let body_l = body.to_lowercase();
        for phrase in &input.phrases {
            if title_l.contains(phrase.as_str()) {
                bonus += 30.0;
            } else if body_l.contains(phrase.as_str()) {
                bonus += 10.0;
            }
        }
        if let Some(py) = &input.pinyin {
            if t_py.contains(py.as_str()) {
                bonus += 50.0;
            } else if t_init.contains(py.as_str()) {
                bonus += 45.0;
            } else if b_init.contains(py.as_str()) {
                bonus += 6.0;
            }
        }
        if bonus > 0.0 {
            *scores.entry(page_id).or_insert(0.0) += bonus;
        }
    }

    let mut ranked: Vec<(String, f64)> = scores
        .into_iter()
        .filter(|(_, s)| *s > 0.0)
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(input.limit.max(0) as usize);

    let mut out = Vec::new();
    for (page_id, score) in ranked {
        let row: Option<(String, Option<String>, String)> = conn
            .query_row(
                "SELECT title, icon, body_text FROM search_meta WHERE page_id = ?1",
                params![page_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((title, icon, body_text)) = row {
            out.push(SearchRow {
                page_id,
                title,
                icon,
                score,
                body_text,
            });
        }
    }
    Ok(out)
}

/* ---------- 数据库（M1b，镜像 core Storage 数据库接口） ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseRow {
    pub page: PageMeta,
    pub values: serde_json::Value,
    pub sort_order: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseData {
    pub def: serde_json::Value,
    pub rows: Vec<DatabaseRow>,
}

#[tauri::command]
pub fn get_database(state: State<'_, DbState>, page_id: String) -> CmdResult<Option<DatabaseData>> {
    let conn = lock(&state)?;
    let def_json: Option<String> = conn
        .query_row(
            "SELECT def_json FROM databases WHERE page_id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(def_json) = def_json else { return Ok(None) };
    let mut stmt = conn
        .prepare(
            "SELECT p.*, rv.values_json, rv.sort_order AS row_sort
             FROM row_values rv JOIN pages p ON p.id = rv.row_page_id
             WHERE rv.database_id = ?1 AND p.deleted_at IS NULL
             ORDER BY rv.sort_order, p.created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            let values_raw: String = row.get("values_json")?;
            Ok(DatabaseRow {
                page: row_to_page(row)?,
                values: serde_json::from_str(&values_raw)
                    .unwrap_or_else(|_| serde_json::json!({})),
                sort_order: row.get("row_sort")?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(Some(DatabaseData {
        def: serde_json::from_str(&def_json).unwrap_or(serde_json::Value::Null),
        rows: out,
    }))
}

#[tauri::command]
pub fn save_database_def(state: State<'_, DbState>, def: serde_json::Value) -> CmdResult<()> {
    let conn = lock(&state)?;
    let page_id = def
        .get("pageId")
        .and_then(|v| v.as_str())
        .ok_or("def.pageId missing")?
        .to_string();
    conn.execute(
        "INSERT INTO databases (page_id, def_json) VALUES (?1, ?2)
         ON CONFLICT(page_id) DO UPDATE SET def_json = excluded.def_json",
        params![page_id, def.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn create_row(
    state: State<'_, DbState>,
    database_id: String,
    title: Option<String>,
) -> CmdResult<PageMeta> {
    let mut conn = lock(&state)?;
    let workspace_id: String = conn
        .query_row(
            "SELECT workspace_id FROM pages WHERE id = ?1",
            params![database_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let max_order: Option<f64> = conn
        .query_row(
            "SELECT MAX(sort_order) FROM row_values WHERE database_id = ?1",
            params![database_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    let page = PageMeta {
        id: uuid::Uuid::new_v4().to_string(),
        workspace_id,
        parent_id: None,
        kind: "row".to_string(),
        database_id: Some(database_id.clone()),
        title: title.unwrap_or_default(),
        icon: None,
        cover: None,
        tags: Vec::new(),
        sort_order: 0.0,
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO pages (id, workspace_id, parent_id, kind, database_id, title,
                            icon, cover, tags_json, sort_order, created_at,
                            updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            page.id,
            page.workspace_id,
            page.parent_id,
            page.kind,
            page.database_id,
            page.title,
            page.icon,
            page.cover,
            "[]",
            page.sort_order,
            page.created_at,
            page.updated_at,
            page.deleted_at
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO row_values (row_page_id, database_id, values_json, sort_order)
         VALUES (?1, ?2, '{}', ?3)",
        params![
            page.id,
            database_id,
            max_order.map(|m| m + 1.0).unwrap_or(0.0)
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(page)
}

#[tauri::command]
pub fn update_row_values(
    state: State<'_, DbState>,
    row_page_id: String,
    values: serde_json::Value,
) -> CmdResult<()> {
    let conn = lock(&state)?;
    conn.execute(
        "UPDATE row_values SET values_json = ?1 WHERE row_page_id = ?2",
        params![values.to_string(), row_page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn reorder_rows(
    state: State<'_, DbState>,
    database_id: String,
    ordered_row_ids: Vec<String>,
) -> CmdResult<()> {
    let mut conn = lock(&state)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for (i, id) in ordered_row_ids.iter().enumerate() {
        tx.execute(
            "UPDATE row_values SET sort_order = ?1
             WHERE row_page_id = ?2 AND database_id = ?3",
            params![i as f64, id, database_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/* ---------- 版本历史 + 模板（M1c，镜像 core Storage） ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageVersionMeta {
    pub id: String,
    pub page_id: String,
    pub title: String,
    pub chars: i64,
    pub created_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageVersion {
    pub id: String,
    pub page_id: String,
    pub title: String,
    pub chars: i64,
    pub created_at: i64,
    pub content: serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageTemplate {
    pub id: String,
    pub name: String,
    pub icon: Option<String>,
    pub content: serde_json::Value,
    pub created_at: i64,
}

/// 正文字数（不含空白）：递归数 text 字段，与 TS contentChars 同规则。
fn content_chars(node: &serde_json::Value) -> i64 {
    match node {
        serde_json::Value::Array(items) => items.iter().map(content_chars).sum(),
        serde_json::Value::Object(map) => {
            let mut n = 0i64;
            if let Some(serde_json::Value::String(text)) = map.get("text") {
                n += text.chars().filter(|c| !c.is_whitespace()).count() as i64;
            }
            for key in ["content", "rows", "cells", "children"] {
                if let Some(v) = map.get(key) {
                    n += content_chars(v);
                }
            }
            n
        }
        _ => 0,
    }
}

fn write_snapshot(
    conn: &Connection,
    page_id: &str,
    content: &serde_json::Value,
    chars: i64,
) -> CmdResult<PageVersionMeta> {
    let title: String = conn
        .query_row("SELECT title FROM pages WHERE id = ?1", params![page_id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let meta = PageVersionMeta {
        id: uuid::Uuid::new_v4().to_string(),
        page_id: page_id.to_string(),
        title,
        chars,
        created_at: now_ms(),
    };
    conn.execute(
        "INSERT INTO page_versions (id, page_id, title, chars, content_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            meta.id,
            meta.page_id,
            meta.title,
            meta.chars,
            content.to_string(),
            meta.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    // 每页保留最近 50 版
    conn.execute(
        "DELETE FROM page_versions WHERE page_id = ?1 AND id NOT IN (
             SELECT id FROM page_versions WHERE page_id = ?1
             ORDER BY created_at DESC LIMIT 50)",
        params![page_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(meta)
}

/// 节流：距上一版 ≥5 分钟、或字数变化 ≥20% 且 ≥200 字才打一版。
fn maybe_snapshot(
    conn: &Connection,
    page_id: &str,
    content: &serde_json::Value,
) -> CmdResult<()> {
    let latest: Option<(i64, i64)> = conn
        .query_row(
            "SELECT chars, created_at FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![page_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let chars = content_chars(content);
    if let Some((latest_chars, latest_at)) = latest {
        let aged = now_ms() - latest_at >= 5 * 60 * 1000;
        let delta = (chars - latest_chars).abs();
        let big_change = delta >= 200 && (delta as f64) >= latest_chars as f64 * 0.2;
        if !aged && !big_change {
            return Ok(());
        }
    }
    write_snapshot(conn, page_id, content, chars)?;
    Ok(())
}

#[tauri::command]
pub fn list_versions(
    state: State<'_, DbState>,
    page_id: String,
) -> CmdResult<Vec<PageVersionMeta>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, page_id, title, chars, created_at FROM page_versions
             WHERE page_id = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![page_id], |row| {
            Ok(PageVersionMeta {
                id: row.get(0)?,
                page_id: row.get(1)?,
                title: row.get(2)?,
                chars: row.get(3)?,
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[tauri::command]
pub fn get_version(
    state: State<'_, DbState>,
    version_id: String,
) -> CmdResult<Option<PageVersion>> {
    let conn = lock(&state)?;
    let row: Option<(String, String, String, i64, i64, String)> = conn
        .query_row(
            "SELECT id, page_id, title, chars, created_at, content_json
             FROM page_versions WHERE id = ?1",
            params![version_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(row.map(|(id, page_id, title, chars, created_at, content_json)| PageVersion {
        id,
        page_id,
        title,
        chars,
        created_at,
        content: serde_json::from_str(&content_json).unwrap_or(serde_json::Value::Null),
    }))
}

#[tauri::command]
pub fn create_version(
    state: State<'_, DbState>,
    page_id: String,
) -> CmdResult<Option<PageVersionMeta>> {
    let conn = lock(&state)?;
    let content_json: Option<String> = conn
        .query_row(
            "SELECT content_json FROM page_docs WHERE page_id = ?1",
            params![page_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match content_json {
        None => Ok(None),
        Some(json) => {
            let content: serde_json::Value =
                serde_json::from_str(&json).unwrap_or(serde_json::Value::Null);
            let chars = content_chars(&content);
            Ok(Some(write_snapshot(&conn, &page_id, &content, chars)?))
        }
    }
}

#[tauri::command]
pub fn list_templates(state: State<'_, DbState>) -> CmdResult<Vec<PageTemplate>> {
    let conn = lock(&state)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, icon, content_json, created_at FROM templates
             ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let content_json: String = row.get(3)?;
            Ok(PageTemplate {
                id: row.get(0)?,
                name: row.get(1)?,
                icon: row.get(2)?,
                content: serde_json::from_str(&content_json)
                    .unwrap_or(serde_json::Value::Null),
                created_at: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTemplateInput {
    pub name: String,
    pub icon: Option<String>,
    pub content: serde_json::Value,
}

#[tauri::command]
pub fn save_template(
    state: State<'_, DbState>,
    input: SaveTemplateInput,
) -> CmdResult<PageTemplate> {
    let conn = lock(&state)?;
    let template = PageTemplate {
        id: uuid::Uuid::new_v4().to_string(),
        name: input.name,
        icon: input.icon,
        content: input.content,
        created_at: now_ms(),
    };
    conn.execute(
        "INSERT INTO templates (id, name, icon, content_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            template.id,
            template.name,
            template.icon,
            template.content.to_string(),
            template.created_at
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(template)
}

#[tauri::command]
pub fn delete_template(state: State<'_, DbState>, id: String) -> CmdResult<()> {
    let conn = lock(&state)?;
    conn.execute("DELETE FROM templates WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}
